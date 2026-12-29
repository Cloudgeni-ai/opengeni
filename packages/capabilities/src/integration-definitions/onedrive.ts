import { accountIdentityFacet } from "./facets";
import {
  MICROSOFT_GRAPH_BASE_URL,
  MICROSOFT_GRAPH_OPENAPI_PIN,
  MICROSOFT_GRAPH_OPENAPI_URL,
  microsoftOAuth,
} from "./microsoft-graph";
import type { IntegrationDefinition } from "./types";

const FILES_SCOPE = ["Files.ReadWrite.All"] as const;

export const MICROSOFT_ONEDRIVE_INTEGRATION_DEFINITION: IntegrationDefinition = {
  id: "microsoft-onedrive",
  name: "OneDrive",
  summary: "Drives, files, folders, sharing links, and permissions.",
  protocol: "openapi",
  provider: { id: "microsoft", domain: "graph.microsoft.com" },
  source: {
    kind: "openapi",
    url: MICROSOFT_GRAPH_OPENAPI_URL,
    pinned: MICROSOFT_GRAPH_OPENAPI_PIN,
    schemaMode: "provider_validated_json",
    operationAllowlist: [
      {
        path: "/me/drive",
        method: "get",
        summary: "Get my drive",
        requiredScopes: FILES_SCOPE,
        description:
          "Read the signed-in person's OneDrive, including its id, which the other file tools take as drive-id.",
      },
      {
        path: "/me/drives",
        method: "get",
        summary: "List drives",
        requiredScopes: FILES_SCOPE,
        description: "List the drives the signed-in person can use, with their ids.",
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/children",
        method: "get",
        summary: "List folder contents",
        odataSkipToken: true,
        requiredScopes: FILES_SCOPE,
        description:
          "List the files and folders in a folder. Use driveItem-id root for the top of the drive.",
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}",
        method: "get",
        summary: "Get file or folder",
        requiredScopes: FILES_SCOPE,
        description:
          "Read a file or folder by its id. A file's response includes @microsoft.graph.downloadUrl, a short-lived pre-authenticated link to its content.",
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}",
        method: "get",
        operationId: "drives.getItemByPath",
        summary: "Get file or folder by path",
        requestPath: "/drives/{drive-id}/root:/{+path}",
        pathParameterDescriptions: {
          path: "The item's path from the top of the drive, for example Documents/Plan.docx, as plain text.",
        },
        requiredScopes: FILES_SCOPE,
        description: "Read a file or folder by its path from the top of the drive.",
      },
      {
        path: "/drives/{drive-id}/search(q='{q}')",
        method: "get",
        summary: "Search files",
        requiredScopes: FILES_SCOPE,
        description: "Search the drive's file and folder names, content and metadata for q.",
      },
      {
        path: "/drives/{drive-id}/recent()",
        method: "get",
        summary: "List recent files",
        requiredScopes: FILES_SCOPE,
        description: "List the files the signed-in person used recently.",
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/content",
        method: "get",
        summary: "Download file",
        requiredScopes: FILES_SCOPE,
        description: "Download a file's content by its id.",
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/content",
        method: "put",
        operationId: "drives.uploadFile",
        summary: "Upload file",
        requestPath: "/drives/{drive-id}/items/{driveItem-id}:/{+path}:/content",
        pathParameterDescriptions: {
          path: "The new file's name, or its path below the folder, for example notes.txt, as plain text.",
        },
        requiredScopes: FILES_SCOPE,
        description:
          "Upload a small file (up to 4 MB) into a folder, creating it or replacing a file with the same name. driveItem-id is the folder's id, or root for the top of the drive. Send the file's text as the body.",
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/content",
        method: "put",
        summary: "Replace file content",
        requiredScopes: FILES_SCOPE,
        description:
          "Replace an existing file's content (up to 4 MB) by its id. Send the file's text as the body.",
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/children",
        method: "post",
        summary: "Create folder",
        requiredScopes: FILES_SCOPE,
        description:
          'Create a folder inside a folder (driveItem-id root for the top of the drive). Send {"name":"...","folder":{},"@microsoft.graph.conflictBehavior":"rename"}.',
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}",
        method: "patch",
        summary: "Move or rename",
        requiredScopes: FILES_SCOPE,
        description:
          'Rename a file or folder with {"name":"..."}, or move it with {"parentReference":{"id":"<folder id>"}}.',
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}",
        method: "delete",
        summary: "Delete file or folder",
        requiredScopes: FILES_SCOPE,
        description: "Delete a file or folder by its id; it moves to the recycle bin.",
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/copy",
        method: "post",
        summary: "Copy file or folder",
        requiredScopes: FILES_SCOPE,
        description:
          'Copy a file or folder. Send {"parentReference":{"driveId":"...","id":"<folder id>"},"name":"..."}. The copy finishes in the background.',
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/createLink",
        method: "post",
        summary: "Create sharing link",
        requiredScopes: FILES_SCOPE,
        description:
          'Create a sharing link to a file or folder. Send {"type":"view" or "edit","scope":"organization" or "anonymous"}. Returns the link URL.',
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/invite",
        method: "post",
        summary: "Share with people",
        requiredScopes: FILES_SCOPE,
        description:
          'Share a file or folder with people. Send {"recipients":[{"email":"..."}],"roles":["read"] or ["write"],"requireSignIn":true,"sendInvitation":true,"message":"..."}.',
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/permissions",
        method: "get",
        summary: "List sharing permissions",
        requiredScopes: FILES_SCOPE,
        description: "List who a file or folder is shared with, and its sharing links.",
      },
      {
        path: "/drives/{drive-id}/items/{driveItem-id}/versions",
        method: "get",
        summary: "List file versions",
        requiredScopes: FILES_SCOPE,
        description: "List the earlier versions of a file.",
      },
      {
        path: "/shares/{sharedDriveItem-id}/driveItem",
        method: "get",
        summary: "Open sharing link",
        requiredScopes: FILES_SCOPE,
        description:
          "Read the file or folder a sharing link points to. sharedDriveItem-id is u! followed by the link URL, base64url-encoded without padding.",
      },
    ],
    genericPathScope: {
      prefixes: ["/me/drive", "/me/drives", "/drives", "/shares"],
      // Excel's nested workbook API is a separate surface, not file management.
      excludedPrefixes: ["/drives/{drive-id}/items/{driveItem-id}/workbook"],
    },
  },
  baseUrl: MICROSOFT_GRAPH_BASE_URL,
  authentication: microsoftOAuth(["Files.ReadWrite.All"]),
  facets: [accountIdentityFacet("microsoft")],
};
