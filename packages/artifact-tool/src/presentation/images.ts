import {
  RasterImageValidationError,
  canonicalizeRasterDataUrl,
  encodeRasterBase64,
  normalizeRasterContentType,
  validateRasterImageBytes,
} from "../raster-image";
import {
  InvalidPresentationInputError,
  type PresentationImageConfig,
  type PresentationImageResolution,
  type PresentationImageResolver,
  type PresentationPosition,
  type PresentationRasterImageContentType,
  UnsupportedPresentationFeatureError,
} from "./contract";
import type { Slide } from "./slides";
import {
  MAX_IMAGE_BYTES,
  assertSafeText,
  normalizePosition,
  validateBorderRadius,
  validateRotation,
} from "./validation";
import { finiteOr, positionTuple } from "./values";

export class PresentationImage {
  readonly id: string;
  name: string;
  position: PresentationPosition;
  fit: "contain" | "cover";
  contentType: string | undefined;
  alt: string;
  prompt: string | undefined;
  crop: { left: number; top: number; right: number; bottom: number } | undefined;
  geometry: "rect" | "roundRect" | "ellipse";
  borderRadius: number | string | undefined;
  rotation: number;
  flipHorizontal: boolean;
  flipVertical: boolean;
  lockAspectRatio: boolean;
  private blob: Uint8Array | undefined;
  private dataUrl: string | undefined;
  private uri: string | undefined;
  private validatedContentType: PresentationRasterImageContentType | undefined;
  private cachedCanonicalDataUrl: string | undefined;

  constructor(
    readonly slide: Slide,
    config: PresentationImageConfig,
  ) {
    this.id = slide.presentation.allocateId("im", this);
    this.name = config.name ?? this.id;
    assertSafeText(this.name, "image name");
    this.position = normalizePosition(config.position ?? config.frame, {
      left: 72,
      top: 120,
      width: 480,
      height: 270,
    });
    this.fit = config.fit ?? "contain";
    if (this.fit !== "contain" && this.fit !== "cover") {
      throw new InvalidPresentationInputError("image fit", "must be contain or cover");
    }
    this.contentType = config.contentType;
    this.alt = config.alt ?? "";
    assertSafeText(this.alt, "image alt");
    this.prompt = config.prompt;
    if (this.prompt !== undefined) assertSafeText(this.prompt, "image prompt");
    this.crop = config.crop ? normalizeCrop(config.crop) : undefined;
    this.geometry = config.geometry ?? "rect";
    if (!(["rect", "roundRect", "ellipse"] as const).includes(this.geometry)) {
      throw new InvalidPresentationInputError("image geometry", "is not supported");
    }
    this.borderRadius = config.borderRadius;
    validateBorderRadius(this.borderRadius, "image borderRadius");
    this.rotation = finiteOr(config.rotation, 0);
    validateRotation(this.rotation, "image rotation");
    this.flipHorizontal = config.flipHorizontal ?? false;
    this.flipVertical = config.flipVertical ?? false;
    this.lockAspectRatio = config.lockAspectRatio ?? false;
    this.assignSource(config);
  }

  get frame(): PresentationPosition {
    return this.position;
  }

  set frame(value: PresentationPosition) {
    this.position = normalizePosition(value);
  }

  replace(config: PresentationImageConfig): void {
    if (config.alt !== undefined) assertSafeText(config.alt, "image alt");
    if (config.prompt !== undefined) assertSafeText(config.prompt, "image prompt");
    if (config.fit !== undefined && config.fit !== "contain" && config.fit !== "cover") {
      throw new InvalidPresentationInputError("image fit", "must be contain or cover");
    }
    this.assignSource(config);
    if (config.alt !== undefined) this.alt = config.alt;
    if (config.fit !== undefined) this.fit = config.fit;
    if (config.prompt !== undefined) this.prompt = config.prompt;
  }

  /**
   * Explicitly materializes a host-owned URI into trusted raster bytes.
   *
   * Render and file export never invoke resolvers, fetch, or read files. A host
   * must call this method deliberately, and returned bytes still pass the same
   * MIME/signature validation as direct `blob` input.
   */
  async resolveUri(): Promise<void> {
    if (!this.uri) {
      throw new InvalidPresentationInputError(
        "image uri",
        `Image ${this.id} has no URI to resolve`,
      );
    }
    const uri = this.uri;
    assertSafeText(this.name, `image ${this.id} name`);
    let resolution: PresentationImageResolution;
    try {
      resolution = await this.slide.presentation.resolveImageUri({
        uri,
        imageId: this.id,
        name: this.name,
      });
    } catch (error) {
      const failure = new InvalidPresentationInputError(
        "image resolver",
        `failed to resolve image ${this.id}`,
      );
      Object.defineProperty(failure, "cause", { value: error, enumerable: false });
      throw failure;
    }
    if (!resolution || typeof resolution !== "object" || !("blob" in resolution)) {
      throw new InvalidPresentationInputError(
        "image resolver",
        "must return { blob, contentType? }",
      );
    }
    this.assignSource({
      blob: resolution.blob,
      ...(resolution.contentType ? { contentType: resolution.contentType } : {}),
    });
  }

  sourceForSvg(): string | undefined {
    if (this.uri) throw unresolvedImageUriError(this.id);
    if (this.dataUrl) {
      if (!this.contentType) {
        throw new InvalidPresentationInputError(
          "image contentType",
          `Image ${this.id} has no validated raster MIME type`,
        );
      }
      const contentType = normalizeRasterMime(this.contentType);
      if (
        contentType !== this.validatedContentType ||
        !this.dataUrl.startsWith(`data:${contentType};base64,`)
      ) {
        throw new InvalidPresentationInputError(
          "image contentType",
          `Image ${this.id} MIME type no longer matches its data URL`,
        );
      }
      return (this.cachedCanonicalDataUrl ??= this.dataUrl);
    }
    if (this.blob) {
      if (!this.contentType) {
        throw new InvalidPresentationInputError(
          "image contentType",
          `Image ${this.id} has no validated raster MIME type`,
        );
      }
      const contentType = normalizeRasterMime(this.contentType);
      if (contentType !== this.validatedContentType) {
        throw new InvalidPresentationInputError(
          "image contentType",
          `Image ${this.id} MIME type no longer matches its validated bytes`,
        );
      }
      return (this.cachedCanonicalDataUrl ??= `data:${contentType};base64,${encodeRasterBase64(this.blob)}`);
    }
    return undefined;
  }

  sourceForPptx(): { data: string } {
    const source = this.sourceForSvg();
    if (!source) {
      throw new UnsupportedPresentationFeatureError(
        "prompt-only image PPTX export",
        `Image ${this.id} must be regenerated to validated raster bytes or a raster data URL before export`,
      );
    }
    return { data: source };
  }

  inspectRecord(slideIndex: number): Record<string, unknown> {
    return {
      kind: "image",
      id: this.id,
      slide: slideIndex + 1,
      name: this.name,
      alt: this.alt,
      prompt: this.prompt,
      fit: this.fit,
      geometry: this.geometry,
      source: this.blob ? "blob" : this.dataUrl ? "dataUrl" : this.uri ? "uri" : "prompt",
      bbox: positionTuple(this.position),
      bboxUnit: "px",
    };
  }

  layoutSnapshot(): Record<string, unknown> {
    return {
      kind: "image",
      id: this.id,
      name: this.name,
      alt: this.alt,
      prompt: this.prompt,
      fit: this.fit,
      geometry: this.geometry,
      position: { ...this.position },
      crop: this.crop ? { ...this.crop } : undefined,
      rotation: this.rotation,
    };
  }

  private assignSource(config: PresentationImageConfig): void {
    const concrete = [
      "blob" in config && config.blob !== undefined,
      "dataUrl" in config && config.dataUrl !== undefined,
      "uri" in config && config.uri !== undefined,
    ].filter(Boolean).length;
    if (concrete > 1)
      throw new InvalidPresentationInputError(
        "image source",
        "accepts exactly one concrete source: blob, dataUrl, or uri",
      );
    if (concrete === 0 && !config.prompt)
      throw new InvalidPresentationInputError(
        "image source",
        "requires blob, dataUrl, uri, or prompt",
      );

    let blob: Uint8Array | undefined;
    let dataUrl: string | undefined;
    let uri: string | undefined;
    let contentType: PresentationRasterImageContentType | undefined;

    if ("blob" in config && config.blob !== undefined) {
      const bytes = copyImageBytes(config.blob);
      blob = bytes;
      contentType = validateRasterBytes(bytes, config.contentType, "image blob");
    } else if ("dataUrl" in config && config.dataUrl !== undefined) {
      const parsed = parseRasterDataUrl(config.dataUrl);
      if (
        config.contentType !== undefined &&
        normalizeRasterMime(config.contentType) !== parsed.type
      ) {
        throw new InvalidPresentationInputError(
          "image contentType",
          "does not match the data URL MIME type",
        );
      }
      dataUrl = parsed.canonical;
      contentType = parsed.type;
    } else if ("uri" in config && config.uri !== undefined) {
      this.slide.presentation.assertImageUriAccepted(config.uri);
      uri = config.uri;
    }

    this.blob = blob;
    this.dataUrl = dataUrl;
    this.uri = uri;
    this.contentType = contentType;
    this.validatedContentType = contentType;
    this.cachedCanonicalDataUrl = undefined;
  }
}

export class PresentationImageCollection {
  readonly items: PresentationImage[] = [];

  constructor(private readonly slide: Slide) {}

  add(config: PresentationImageConfig): PresentationImage {
    const image = new PresentationImage(this.slide, config);
    this.items.push(image);
    this.slide.appendElement(image);
    return image;
  }
}

const FORBIDDEN_IMAGE_URI_SCHEMES = new Set([
  "blob",
  "data",
  "file",
  "ftp",
  "ftps",
  "http",
  "https",
  "javascript",
]);

export function validateImageUriPolicy(
  resolver: PresentationImageResolver | undefined,
  schemes: readonly string[] | undefined,
): ReadonlySet<string> {
  if (schemes !== undefined && !Array.isArray(schemes)) {
    throw new InvalidPresentationInputError("allowedImageUriSchemes", "must be an array");
  }
  const normalized = new Set<string>();
  for (const value of schemes ?? []) {
    if (typeof value !== "string" || !/^[a-z][a-z0-9+.-]*$/i.test(value)) {
      throw new InvalidPresentationInputError(
        "allowedImageUriSchemes",
        "contains an invalid URI scheme",
      );
    }
    const scheme = value.toLowerCase();
    if (FORBIDDEN_IMAGE_URI_SCHEMES.has(scheme)) {
      throw new InvalidPresentationInputError(
        "allowedImageUriSchemes",
        `${scheme}: is reserved for active, local, or remote resources`,
      );
    }
    normalized.add(scheme);
  }
  if (!resolver && normalized.size > 0) {
    throw new InvalidPresentationInputError(
      "allowedImageUriSchemes",
      "requires an injected imageResolver",
    );
  }
  return normalized;
}

export function imageUriScheme(uri: string): string {
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(uri);
  if (!match) {
    throw new InvalidPresentationInputError(
      "image uri",
      "must use a host-owned, explicitly allowed URI scheme",
    );
  }
  return match[1]!.toLowerCase();
}

function copyImageBytes(value: ArrayBuffer | Uint8Array): Uint8Array {
  if (!(value instanceof ArrayBuffer) && !(value instanceof Uint8Array)) {
    throw new InvalidPresentationInputError("image blob", "must be an ArrayBuffer or Uint8Array");
  }
  const bytes =
    value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value.slice(0));
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new InvalidPresentationInputError(
      "image blob",
      `must contain between 1 and ${MAX_IMAGE_BYTES} bytes`,
    );
  }
  return bytes;
}

function normalizeRasterMime(value: string): PresentationRasterImageContentType {
  try {
    return normalizeRasterContentType(value);
  } catch (error) {
    if (error instanceof RasterImageValidationError) {
      throw new InvalidPresentationInputError("image contentType", error.detail);
    }
    throw error;
  }
}

function validateRasterBytes(
  bytes: Uint8Array,
  declaredType: string | undefined,
  field: string,
): PresentationRasterImageContentType {
  try {
    return validateRasterImageBytes(bytes, declaredType);
  } catch (error) {
    if (error instanceof RasterImageValidationError) {
      throw new InvalidPresentationInputError(field, error.detail);
    }
    throw error;
  }
}

function parseRasterDataUrl(value: string): {
  type: PresentationRasterImageContentType;
  canonical: string;
} {
  try {
    const result = canonicalizeRasterDataUrl(value, MAX_IMAGE_BYTES);
    return { type: result.contentType, canonical: result.canonical };
  } catch (error) {
    if (error instanceof RasterImageValidationError) {
      throw new InvalidPresentationInputError("image dataUrl", error.detail);
    }
    throw error;
  }
}

function unresolvedImageUriError(id: string): UnsupportedPresentationFeatureError {
  return new UnsupportedPresentationFeatureError(
    "unresolved image URI",
    `Image ${id} is a host reference. Call image.resolveUri() explicitly before render or export`,
  );
}

export function normalizeCrop(crop: {
  left: number;
  top: number;
  right: number;
  bottom: number;
}): typeof crop {
  const normalized = { ...crop };
  if (
    !Object.values(normalized).every(
      (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1,
    )
  ) {
    throw new InvalidPresentationInputError("image crop", "values must be between 0 and 1");
  }
  if (normalized.left + normalized.right >= 1 || normalized.top + normalized.bottom >= 1) {
    throw new InvalidPresentationInputError(
      "image crop",
      "cannot remove the complete source image",
    );
  }
  return normalized;
}
