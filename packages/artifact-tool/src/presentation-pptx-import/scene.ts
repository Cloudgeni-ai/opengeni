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
  pptxXmlSecurity,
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
import { parseTable } from "./table";
import { parseTextBody } from "./text";
import { parseBackground, parseFill, parseLine } from "./theme";
import {
  CHART_GRAPHIC_URI,
  PRESENTATION_NAMESPACE,
  TABLE_GRAPHIC_URI,
  booleanAttribute,
  byRelationshipId,
  emuNumber,
  optionalInteger,
  positiveEmu,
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
      throw pptxXmlSecurity(
        "Slide master id references the wrong relationship",
        "invalid-package",
        "ppt/presentation.xml",
      );
    }
    const masterRoot = readXml(context, relationship.partName);
    requireRoot(masterRoot, "sldMaster", PRESENTATION_NAMESPACE, relationship.partName);
    const common = requiredChild(masterRoot, "cSld", relationship.partName);
    const masterRelationships = byRelationshipId(relationshipsFor(context, relationship.partName));
    const elements = parseTemplateTree(
      context,
      requiredChild(common, "spTree", relationship.partName),
      masterRelationships,
      relationship.partName,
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
        throw pptxXmlSecurity(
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
        throw pptxXmlSecurity(
          "Slide layout does not link back to its master",
          "invalid-package",
          layoutRelationship.partName,
        );
      }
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
    throw pptxXmlSecurity("PPTX exceeds its slide limit", "limit-exceeded", "ppt/presentation.xml");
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
      throw pptxXmlSecurity(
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
      throw pptxXmlSecurity(
        "Slide lacks a slide-layout relationship",
        "invalid-package",
        relationship.partName,
      );
    }
    const layout = layoutByPart.get(layoutRelationship.partName);
    if (!layout) {
      throw pptxXmlSecurity(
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
    );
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

function parseTemplateTree(
  context: ImportContext,
  tree: PptxXmlElement,
  relationships: ReadonlyMap<string, Relationship>,
  partName: string,
): PresentationTemplateElement[] {
  const output: PresentationTemplateElement[] = [];
  for (const element of parseSceneTree(context, tree, relationships, partName)) {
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
  transform: Transform = IDENTITY_TRANSFORM,
  depth = 0,
): ParsedElement[] {
  if (depth > 32)
    throw pptxXmlSecurity(
      "Presentation group nesting exceeds its limit",
      "limit-exceeded",
      partName,
    );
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
        output.push({ kind: "shape", config: parseShape(context, element, partName, transform) });
        break;
      case "pic":
        {
          const image = parseImage(context, element, relationships, partName, transform);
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
            throw pptxXmlSecurity(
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
    width: positiveEmu(requiredAttribute(childExtentElement, "cx", partName), partName),
    height: positiveEmu(requiredAttribute(childExtentElement, "cy", partName), partName),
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
    children: parseSceneTree(context, group, relationships, partName, IDENTITY_TRANSFORM, depth),
  };
}

function parseShape(
  context: ImportContext,
  element: PptxXmlElement,
  partName: string,
  transform: Transform,
): PresentationShapeConfig {
  const properties = pptxXmlChild(element, "spPr");
  const xfrm = pptxXmlChild(properties, "xfrm");
  const position = xfrm
    ? applyTransform(rawPositionFromXfrm(xfrm, partName), transform)
    : applyTransform({ left: 0, top: 0, width: 1, height: 1 }, transform);
  const preset =
    pptxXmlAttribute(pptxXmlChild(properties, "prstGeom"), "prst") ??
    (element.localName === "cxnSp" ? "line" : "rect");
  const geometry = mapGeometry(context, preset, partName);
  const text = parseTextBody(context, pptxXmlChild(element, "txBody"), partName);
  const placeholderElement = pptxXmlDescendants(
    pptxXmlChild(element, element.localName === "cxnSp" ? "nvCxnSpPr" : "nvSpPr"),
    "ph",
  )[0];
  const placeholderType = pptxXmlAttribute(placeholderElement, "type");
  const placeholderIndex = optionalInteger(pptxXmlAttribute(placeholderElement, "idx"), partName);
  return {
    geometry,
    name: nonVisualName(element) ?? `Shape ${context.elements}`,
    position,
    fill: parseFill(context, properties, "white") ?? "white",
    line: parseLine(context, pptxXmlChild(properties, "ln"), partName),
    text: text.value,
    textStyle: text.style,
    rotation: xfrm ? rotationFromXfrm(xfrm, partName) : 0,
    ...(placeholderType
      ? {
          placeholder: {
            type: placeholderType,
            ...(placeholderIndex === undefined ? {} : { index: placeholderIndex }),
          },
        }
      : {}),
  };
}

function parseImage(
  context: ImportContext,
  element: PptxXmlElement,
  relationships: ReadonlyMap<string, Relationship>,
  partName: string,
  transform: Transform,
): PresentationImageConfig | undefined {
  const blip = pptxXmlDescendants(element, "blip")[0];
  const relationshipId = requiredRelationshipId(blip, partName, "embed");
  const relationship = relationships.get(relationshipId);
  if (!relationship || relationship.type !== `${OFFICE_RELATIONSHIP_BASE}image`) {
    throw pptxXmlSecurity("Picture references the wrong relationship", "invalid-package", partName);
  }
  if (!isRasterMediaPart(relationship.partName)) {
    addUnsupported(context, "media", relationship.partName);
    return undefined;
  }
  const bytes = readPartBytes(context, relationship.partName);
  context.imageBytes += bytes.byteLength;
  if (context.imageBytes > context.limits.imageBytes) {
    throw pptxXmlSecurity(
      "PPTX exceeds its decoded image byte limit",
      "limit-exceeded",
      relationship.partName,
    );
  }
  const properties = requiredChild(element, "spPr", partName);
  const xfrm = requiredChild(properties, "xfrm", partName);
  const cropElement = pptxXmlDescendants(pptxXmlChild(element, "blipFill"), "srcRect")[0];
  const crop = cropElement
    ? {
        left: cropPercent(pptxXmlAttribute(cropElement, "l"), partName),
        top: cropPercent(pptxXmlAttribute(cropElement, "t"), partName),
        right: cropPercent(pptxXmlAttribute(cropElement, "r"), partName),
        bottom: cropPercent(pptxXmlAttribute(cropElement, "b"), partName),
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
    position: applyTransform(rawPositionFromXfrm(xfrm, partName), transform),
    fit: crop ? "cover" : "contain",
    geometry,
    rotation: rotationFromXfrm(xfrm, partName),
    flipHorizontal: booleanAttribute(xfrm, "flipH"),
    flipVertical: booleanAttribute(xfrm, "flipV"),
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

function cropPercent(value: string | undefined, partName: string): number {
  if (value === undefined) return 0;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100_000) {
    throw pptxXmlSecurity("Picture crop percentage is invalid", "invalid-package", partName);
  }
  return parsed / 1_000;
}
