import type {
  Presentation,
  PresentationGroupConfig,
  PresentationImageConfig,
  PresentationLayout,
  PresentationMaster,
  PresentationShapeConfig,
  PresentationTemplateElement,
} from "../presentation";
import {
  type PptxXmlElement,
  pptxXmlAttribute,
  pptxXmlChild,
  pptxXmlChildren,
  pptxXmlDescendants,
} from "../presentation-pptx-xml";
import { parseChart } from "./chart";
import {
  type ImportContext,
  OFFICE_RELATIONSHIP_BASE,
  type ParsedElement,
  type Relationship,
  type Transform,
  addUnsupported,
  consumeElement,
  pptxSecurity,
} from "./context";
import {
  IDENTITY_TRANSFORM,
  applyTransform,
  mapGeometry,
  mapImageGeometry,
  nonVisualDescription,
  nonVisualName,
  parseFramePosition,
  rawPositionFromXfrm,
  rotationFromXfrm,
} from "./geometry";
import { parseNotes } from "./notes";
import { isRasterMediaPart, readPartBytes, readXml, relationshipsFor } from "./package";
import {
  type PlaceholderTable,
  inheritedPlaceholder,
  layoutPlaceholderTable,
  masterPlaceholderTable,
  masterTextDefaults,
  placeholderElement,
  recordPlaceholder,
} from "./placeholders";
import { parseTable } from "./table";
import { parseBodyDefaults, parseTextBody } from "./text";
import { parseBackground, parseFill, parseLine } from "./theme";
import {
  CHART_GRAPHIC_URI,
  PRESENTATION_NAMESPACE,
  TABLE_GRAPHIC_URI,
  booleanAttribute,
  byRelationshipId,
  emuNumber,
  optionalInteger,
  extentEmu,
  requireRoot,
  requiredAttribute,
  requiredChild,
  requiredRelationshipId,
} from "./xml-values";

export function importMastersAndLayouts(
  context: ImportContext,
  presentation: Presentation,
  presentationRoot: PptxXmlElement,
  presentationRelationships: ReadonlyMap<string, Relationship>,
  masterByPart: Map<string, PresentationMaster>,
  layoutByPart: Map<string, PresentationLayout>,
): void {
  const masterIds = pptxXmlChildren(pptxXmlChild(presentationRoot, "sldMasterIdLst"));
  for (const masterId of masterIds) {
    const relationshipId = requiredRelationshipId(masterId, "ppt/presentation.xml");
    const relationship = presentationRelationships.get(relationshipId);
    if (!relationship || relationship.type !== `${OFFICE_RELATIONSHIP_BASE}slideMaster`) {
      throw pptxSecurity(
        "Slide master id references the wrong relationship",
        "invalid-package",
        "ppt/presentation.xml",
      );
    }
    if (masterByPart.has(relationship.partName)) continue;
    const masterRoot = readXml(context, relationship.partName);
    requireRoot(masterRoot, "sldMaster", PRESENTATION_NAMESPACE, relationship.partName);
    const common = requiredChild(masterRoot, "cSld", relationship.partName);
    const masterRelationships = byRelationshipId(relationshipsFor(context, relationship.partName));
    const masterPlaceholders = masterPlaceholderTable(context, masterRoot);
    const elements = parseTemplateTree(
      context,
      requiredChild(common, "spTree", relationship.partName),
      masterRelationships,
      relationship.partName,
      masterPlaceholders,
    );
    const master = presentation.masters.add({
      name: pptxXmlAttribute(common, "name") ?? `Master ${presentation.masters.items.length + 1}`,
      background: parseBackground(context, common),
      elements,
    });
    masterByPart.set(relationship.partName, master);

    for (const layoutId of pptxXmlChildren(pptxXmlChild(masterRoot, "sldLayoutIdLst"))) {
      const layoutRelationshipId = requiredRelationshipId(layoutId, relationship.partName);
      const layoutRelationship = masterRelationships.get(layoutRelationshipId);
      if (
        !layoutRelationship ||
        layoutRelationship.type !== `${OFFICE_RELATIONSHIP_BASE}slideLayout`
      ) {
        throw pptxSecurity(
          "Slide layout id references the wrong relationship",
          "invalid-package",
          relationship.partName,
        );
      }
      if (layoutByPart.has(layoutRelationship.partName)) continue;
      const layoutRoot = readXml(context, layoutRelationship.partName);
      requireRoot(layoutRoot, "sldLayout", PRESENTATION_NAMESPACE, layoutRelationship.partName);
      const layoutCommon = requiredChild(layoutRoot, "cSld", layoutRelationship.partName);
      const layoutRelationships = byRelationshipId(
        relationshipsFor(context, layoutRelationship.partName),
      );
      const parent = [...layoutRelationships.values()].find(
        (candidate) => candidate.type === `${OFFICE_RELATIONSHIP_BASE}slideMaster`,
      );
      if (!parent || parent.partName !== relationship.partName) {
        throw pptxSecurity(
          "Slide layout does not link back to its master",
          "invalid-package",
          layoutRelationship.partName,
        );
      }
      const layoutPlaceholders = layoutPlaceholderTable(masterPlaceholders);
      context.layoutPlaceholders.set(layoutRelationship.partName, layoutPlaceholders);
      const layout = presentation.layouts.add({
        name:
          pptxXmlAttribute(layoutCommon, "name") ??
          `Layout ${presentation.layouts.items.length + 1}`,
        masterId: master.id,
        background: parseBackground(context, layoutCommon),
        elements: parseTemplateTree(
          context,
          requiredChild(layoutCommon, "spTree", layoutRelationship.partName),
          layoutRelationships,
          layoutRelationship.partName,
          layoutPlaceholders,
        ),
      });
      layoutByPart.set(layoutRelationship.partName, layout);
    }
  }
}

export function importSlides(
  context: ImportContext,
  presentation: Presentation,
  presentationRoot: PptxXmlElement,
  presentationRelationships: ReadonlyMap<string, Relationship>,
  layoutByPart: ReadonlyMap<string, PresentationLayout>,
): void {
  const slideIds = pptxXmlChildren(pptxXmlChild(presentationRoot, "sldIdLst"));
  if (slideIds.length > context.limits.slides) {
    throw pptxSecurity("PPTX exceeds its slide limit", "limit-exceeded", "ppt/presentation.xml");
  }
  const seenParts = new Set<string>();
  for (const slideId of slideIds) {
    const relationshipId = requiredRelationshipId(slideId, "ppt/presentation.xml");
    const relationship = presentationRelationships.get(relationshipId);
    if (
      !relationship ||
      relationship.type !== `${OFFICE_RELATIONSHIP_BASE}slide` ||
      seenParts.has(relationship.partName)
    ) {
      throw pptxSecurity(
        "Slide id references an invalid or duplicate slide",
        "invalid-package",
        "ppt/presentation.xml",
      );
    }
    seenParts.add(relationship.partName);
    const root = readXml(context, relationship.partName);
    requireRoot(root, "sld", PRESENTATION_NAMESPACE, relationship.partName);
    const common = requiredChild(root, "cSld", relationship.partName);
    const relationships = relationshipsFor(context, relationship.partName);
    const relationshipById = byRelationshipId(relationships);
    const slide = presentation.slides.add();
    slide.title = pptxXmlAttribute(common, "name") ?? "";
    slide.background.fill = parseBackground(context, common);
    const layoutRelationship = relationships.find(
      (candidate) => candidate.type === `${OFFICE_RELATIONSHIP_BASE}slideLayout`,
    );
    if (!layoutRelationship) {
      throw pptxSecurity(
        "Slide lacks a slide-layout relationship",
        "invalid-package",
        relationship.partName,
      );
    }
    const layout = layoutByPart.get(layoutRelationship.partName);
    if (!layout) {
      throw pptxSecurity(
        "Slide references an unknown slide layout",
        "invalid-package",
        relationship.partName,
      );
    }
    slide.setLayout(layout);
    const parsed = parseSceneTree(
      context,
      requiredChild(common, "spTree", relationship.partName),
      relationshipById,
      relationship.partName,
      context.layoutPlaceholders.get(layoutRelationship.partName),
    );
    dropRepeatedPlaceholders(parsed);
    let derivedTitle: string | undefined;
    for (const element of parsed) {
      switch (element.kind) {
        case "shape": {
          const shape = slide.shapes.add(element.config);
          if (
            !derivedTitle &&
            (shape.placeholder?.type === "title" || shape.placeholder?.type === "ctrTitle") &&
            shape.text.toString().length > 0
          )
            derivedTitle = shape.text.toString();
          break;
        }
        case "chart":
          slide.charts.add(element.type, element.config ?? {});
          break;
        case "image":
          slide.images.add(element.config);
          break;
        case "table":
          slide.tables.add(element.config);
          break;
        case "group":
          slide.groups.add(element.config);
          break;
      }
    }
    if (derivedTitle) slide.title = derivedTitle;
    const notesRelationship = relationships.find(
      (candidate) => candidate.type === `${OFFICE_RELATIONSHIP_BASE}notesSlide`,
    );
    if (notesRelationship) slide.notes.set(parseNotes(context, notesRelationship.partName));
    if (pptxXmlChild(root, "transition"))
      addUnsupported(context, "transition", relationship.partName);
    if (pptxXmlChild(root, "timing")) addUnsupported(context, "animation", relationship.partName);
  }
}

/**
 * The editor shows one placeholder per type and index on a slide. A repeated
 * one keeps its place and text as an ordinary shape.
 */
function dropRepeatedPlaceholders(
  elements: readonly ParsedElement[],
  seen: Set<string> = new Set(),
): void {
  for (const element of elements) {
    if (element.kind === "group") {
      dropRepeatedPlaceholders(element.config.children ?? [], seen);
    } else if (element.kind === "shape" && element.config.placeholder) {
      const { type, index } = element.config.placeholder;
      const key = `${type}\0${index ?? ""}`;
      if (seen.has(key)) delete element.config.placeholder;
      else seen.add(key);
    }
  }
}

function parseTemplateTree(
  context: ImportContext,
  tree: PptxXmlElement,
  relationships: ReadonlyMap<string, Relationship>,
  partName: string,
  own: PlaceholderTable,
): PresentationTemplateElement[] {
  const output: PresentationTemplateElement[] = [];
  for (const element of parseSceneTree(
    context,
    tree,
    relationships,
    partName,
    own.parent,
    IDENTITY_TRANSFORM,
    0,
    own,
  )) {
    if (element.kind === "group") {
      // The model keeps true groups on slides; template groups remain source-preserved
      // until the package-native writer supports inherited nested group transforms.
      addUnsupported(context, "group", partName);
    } else output.push(element);
  }
  return output;
}

function parseSceneTree(
  context: ImportContext,
  tree: PptxXmlElement,
  relationships: ReadonlyMap<string, Relationship>,
  partName: string,
  inherited: PlaceholderTable | undefined,
  transform: Transform = IDENTITY_TRANSFORM,
  depth = 0,
  own?: PlaceholderTable,
): ParsedElement[] {
  if (depth > 32)
    throw pptxSecurity("Presentation group nesting exceeds its limit", "limit-exceeded", partName);
  const output: ParsedElement[] = [];
  for (const element of pptxXmlChildren(tree)) {
    if (element.localName === "nvGrpSpPr" || element.localName === "grpSpPr") continue;
    consumeElement(context, partName);
    switch (element.localName) {
      case "sp":
      case "cxnSp":
        if (element.localName === "cxnSp") {
          addUnsupported(context, "connector", partName, "style-approximated");
        }
        output.push({
          kind: "shape",
          config: parseShape(context, element, partName, transform, inherited, own),
        });
        break;
      case "pic":
        {
          const image = parseImage(context, element, relationships, partName, transform, inherited);
          if (image) output.push({ kind: "image", config: image });
        }
        break;
      case "graphicFrame": {
        const graphicData = pptxXmlDescendants(element, "graphicData")[0];
        const uri = pptxXmlAttribute(graphicData, "uri");
        if (uri === TABLE_GRAPHIC_URI) {
          output.push({ kind: "table", config: parseTable(context, element, partName, transform) });
        } else if (uri === CHART_GRAPHIC_URI) {
          const chartRef = pptxXmlDescendants(graphicData, "chart")[0];
          const relationshipId = requiredRelationshipId(chartRef, partName);
          const relationship = relationships.get(relationshipId);
          if (!relationship || relationship.type !== `${OFFICE_RELATIONSHIP_BASE}chart`) {
            throw pptxSecurity(
              "Chart frame references the wrong relationship",
              "invalid-package",
              partName,
            );
          }
          const parsed = parseChart(context, relationship.partName);
          if (parsed) {
            const frameName = nonVisualName(element);
            if (frameName) parsed.config.name = frameName;
            parsed.config.position = parseFramePosition(element, partName, transform);
            output.push({ kind: "chart", ...parsed });
          }
        } else {
          addUnsupported(context, "smart-art", partName);
        }
        break;
      }
      case "grpSp": {
        const group = parseGroup(context, element, relationships, partName, transform, depth + 1);
        output.push({ kind: "group", config: group });
        break;
      }
      case "contentPart":
      case "alternateContent":
      case "extLst":
        addUnsupported(context, "custom-geometry", partName);
        break;
      default:
        addUnsupported(context, "custom-geometry", partName);
    }
  }
  return output;
}

function parseGroup(
  context: ImportContext,
  group: PptxXmlElement,
  relationships: ReadonlyMap<string, Relationship>,
  partName: string,
  parentTransform: Transform,
  depth: number,
): PresentationGroupConfig {
  const properties = requiredChild(group, "grpSpPr", partName);
  const xfrm = requiredChild(properties, "xfrm", partName);
  const rawPosition = rawPositionFromXfrm(xfrm, partName);
  const childOffsetElement = requiredChild(xfrm, "chOff", partName);
  const childExtentElement = requiredChild(xfrm, "chExt", partName);
  const childOffset = {
    left: emuNumber(requiredAttribute(childOffsetElement, "x", partName), partName),
    top: emuNumber(requiredAttribute(childOffsetElement, "y", partName), partName),
  };
  const childExtent = {
    width: extentEmu(requiredAttribute(childExtentElement, "cx", partName), partName),
    height: extentEmu(requiredAttribute(childExtentElement, "cy", partName), partName),
  };
  const position = applyTransform(rawPosition, parentTransform);
  const name = nonVisualName(group) ?? `Group ${context.elements}`;
  return {
    name,
    position,
    childOffset,
    childExtent,
    rotation: rotationFromXfrm(xfrm, partName),
    flipHorizontal: booleanAttribute(xfrm, "flipH"),
    flipVertical: booleanAttribute(xfrm, "flipV"),
    // Inherited positions are in slide space, so they don't apply inside a group.
    children: parseSceneTree(
      context,
      group,
      relationships,
      partName,
      undefined,
      IDENTITY_TRANSFORM,
      depth,
    ),
  };
}

function parseShape(
  context: ImportContext,
  element: PptxXmlElement,
  partName: string,
  transform: Transform,
  inheritedTable: PlaceholderTable | undefined,
  ownTable: PlaceholderTable | undefined,
): PresentationShapeConfig {
  const properties = pptxXmlChild(element, "spPr");
  const xfrm = pptxXmlChild(properties, "xfrm");
  const placeholderNode = placeholderElement(
    element,
    element.localName === "cxnSp" ? "nvCxnSpPr" : "nvSpPr",
  );
  const placeholderIndex = optionalInteger(pptxXmlAttribute(placeholderNode, "idx"), partName);
  // A placeholder without a type is a content placeholder.
  const placeholder = placeholderNode
    ? {
        type: pptxXmlAttribute(placeholderNode, "type") || "obj",
        ...(placeholderIndex === undefined ? {} : { index: placeholderIndex }),
      }
    : undefined;
  const inherited = !placeholder
    ? undefined
    : ownTable?.kind === "master"
      ? masterTextDefaults(ownTable, placeholder)
      : inheritedPlaceholder(inheritedTable, placeholder);
  const ownPosition = xfrm ? rawPositionFromXfrm(xfrm, partName) : inherited?.position;
  const position = applyTransform(
    ownPosition ?? { left: 0, top: 0, width: 1, height: 1 },
    transform,
  );
  const preset =
    pptxXmlAttribute(pptxXmlChild(properties, "prstGeom"), "prst") ??
    (element.localName === "cxnSp" ? "line" : "rect");
  const geometry = mapGeometry(context, preset, partName);
  const body = pptxXmlChild(element, "txBody");
  const textStyle = placeholder
    ? { ...inherited?.textStyle, ...parseBodyDefaults(context, body) }
    : {};
  const text = parseTextBody(context, body, partName, textStyle);
  const rotation = xfrm ? rotationFromXfrm(xfrm, partName) : (inherited?.rotation ?? 0);
  const defaultFill =
    placeholder && !hasOtherFill(element, properties) ? (inherited?.fill ?? "none") : "white";
  const fill = parseFill(context, properties, defaultFill) ?? defaultFill;
  const lineNode = pptxXmlChild(properties, "ln");
  const line =
    !lineNode && inherited?.line ? inherited.line : parseLine(context, lineNode, partName);
  if (placeholder && ownTable) {
    recordPlaceholder(ownTable, placeholder, {
      ...(ownPosition ? { position: ownPosition } : {}),
      rotation,
      fill,
      line,
      textStyle,
    });
  }
  return {
    geometry,
    name: nonVisualName(element) ?? `Shape ${context.elements}`,
    position,
    fill,
    line,
    text: text.value,
    textStyle: text.style,
    rotation,
    ...(placeholder ? { placeholder } : {}),
  };
}

/** A fill the editor can't show, or one that comes from a theme style. */
function hasOtherFill(element: PptxXmlElement, properties: PptxXmlElement | undefined): boolean {
  return (
    pptxXmlChild(element, "style") !== undefined ||
    ["solidFill", "gradFill", "blipFill", "pattFill", "grpFill"].some(
      (name) => pptxXmlChild(properties, name) !== undefined,
    )
  );
}

function parseImage(
  context: ImportContext,
  element: PptxXmlElement,
  relationships: ReadonlyMap<string, Relationship>,
  partName: string,
  transform: Transform,
  inheritedTable: PlaceholderTable | undefined,
): PresentationImageConfig | undefined {
  const blip = pptxXmlDescendants(element, "blip")[0];
  const relationshipId = requiredRelationshipId(blip, partName, "embed");
  const relationship = relationships.get(relationshipId);
  if (!relationship || relationship.type !== `${OFFICE_RELATIONSHIP_BASE}image`) {
    throw pptxSecurity("Picture references the wrong relationship", "invalid-package", partName);
  }
  if (!isRasterMediaPart(relationship.partName)) {
    addUnsupported(context, "media", relationship.partName);
    return undefined;
  }
  const bytes = readPartBytes(context, relationship.partName);
  context.imageBytes += bytes.byteLength;
  if (context.imageBytes > context.limits.imageBytes) {
    throw pptxSecurity(
      "PPTX exceeds its decoded image byte limit",
      "limit-exceeded",
      relationship.partName,
    );
  }
  const properties = requiredChild(element, "spPr", partName);
  const placeholderNode = placeholderElement(element, "nvPicPr");
  const placeholderIndex = optionalInteger(pptxXmlAttribute(placeholderNode, "idx"), partName);
  const inherited = placeholderNode
    ? inheritedPlaceholder(inheritedTable, {
        type: pptxXmlAttribute(placeholderNode, "type") || "obj",
        ...(placeholderIndex === undefined ? {} : { index: placeholderIndex }),
      })
    : undefined;
  const xfrm = inherited?.position
    ? pptxXmlChild(properties, "xfrm")
    : requiredChild(properties, "xfrm", partName);
  const cropElement = pptxXmlDescendants(pptxXmlChild(element, "blipFill"), "srcRect")[0];
  const crop = cropElement
    ? {
        left: cropFraction(pptxXmlAttribute(cropElement, "l"), partName),
        top: cropFraction(pptxXmlAttribute(cropElement, "t"), partName),
        right: cropFraction(pptxXmlAttribute(cropElement, "r"), partName),
        bottom: cropFraction(pptxXmlAttribute(cropElement, "b"), partName),
      }
    : undefined;
  const geometry = mapImageGeometry(
    pptxXmlAttribute(pptxXmlChild(properties, "prstGeom"), "prst") ?? "rect",
  );
  const name = nonVisualName(element) ?? `Image ${context.elements}`;
  const description = nonVisualDescription(element) ?? "";
  const imageConfig: PresentationImageConfig = {
    blob: bytes.slice(),
    contentType: rasterContentType(relationship.partName),
    name,
    alt: description,
    position: applyTransform(
      xfrm ? rawPositionFromXfrm(xfrm, partName) : inherited!.position!,
      transform,
    ),
    fit: crop ? "cover" : "contain",
    geometry,
    rotation: xfrm ? rotationFromXfrm(xfrm, partName) : (inherited?.rotation ?? 0),
    flipHorizontal: xfrm ? booleanAttribute(xfrm, "flipH") : false,
    flipVertical: xfrm ? booleanAttribute(xfrm, "flipV") : false,
    lockAspectRatio: booleanAttribute(pptxXmlDescendants(element, "picLocks")[0], "noChangeAspect"),
    ...(crop ? { crop } : {}),
  };
  return imageConfig;
}

function rasterContentType(
  partName: string,
): "image/png" | "image/jpeg" | "image/gif" | "image/webp" {
  const extension = partName.slice(partName.lastIndexOf(".") + 1).toLowerCase();
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "gif") return "image/gif";
  return "image/webp";
}

/** The editor can't show a crop, so only one too small to notice is accepted. */
const LARGEST_UNNOTICED_CROP = 0.01;

/** Reads one side's crop, stored in thousandths of a percent, as a share of the picture. */
function cropFraction(value: string | undefined, partName: string): number {
  if (value === undefined) return 0;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100_000) {
    throw pptxSecurity("Picture crop percentage is invalid", "invalid-package", partName);
  }
  const fraction = parsed / 100_000;
  if (fraction > LARGEST_UNNOTICED_CROP) {
    throw pptxSecurity("Cropped pictures are not supported", "invalid-package", partName);
  }
  return fraction;
}
