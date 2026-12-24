import { mailboxFacets } from "./facets";
import {
  MICROSOFT_GRAPH_BASE_URL,
  MICROSOFT_GRAPH_OPENAPI_PIN,
  MICROSOFT_GRAPH_OPENAPI_URL,
  RECIPIENTS_EXAMPLE,
  microsoftOAuth,
} from "./microsoft-graph";
import type { IntegrationDefinition } from "./types";

const MAIL_SCOPE = ["Mail.ReadWrite"] as const;

const MAIL_SEND_SCOPE = ["Mail.Send"] as const;

const MAILBOX_SETTINGS_SCOPE = ["MailboxSettings.ReadWrite"] as const;

/** Prefixes behind the generic find and call tools (the earlier tool scope). */
const OUTLOOK_MAIL_PATH_PREFIXES = [
  "/me/messages",
  "/me/mailFolders",
  "/me/sendMail",
  "/me/getMailTips",
  "/me/inferenceClassification",
  "/me/mailboxSettings",
  "/me/outlook",
] as const;

export const MICROSOFT_OUTLOOK_MAIL_INTEGRATION_DEFINITION: IntegrationDefinition = {
  id: "microsoft-outlook-mail",
  name: "Outlook Mail",
  summary: "Messages, folders, attachments, settings, and sending mail.",
  protocol: "openapi",
  provider: { id: "microsoft", domain: "graph.microsoft.com" },
  source: {
    kind: "openapi",
    url: MICROSOFT_GRAPH_OPENAPI_URL,
    pinned: MICROSOFT_GRAPH_OPENAPI_PIN,
    schemaMode: "provider_validated_json",
    operationAllowlist: [
      {
        path: "/me/messages",
        method: "get",
        summary: "List messages",
        requiredScopes: MAIL_SCOPE,
        description:
          "List messages in the signed-in person's mailbox, across folders. Search with $search=\"words\" (it can't be combined with $filter or $orderby), filter with $filter, pick fields with $select, and page with $top and $skip or @odata.nextLink.",
      },
      {
        path: "/me/messages/{message-id}",
        method: "get",
        summary: "Get message",
        requiredScopes: MAIL_SCOPE,
        description: "Read one message in the signed-in person's mailbox by its id.",
      },
      {
        path: "/me/sendMail",
        method: "post",
        summary: "Send mail",
        requiredScopes: MAIL_SEND_SCOPE,
        description: `Send a new message right away as the signed-in person. Send {"message":{"subject":"...","body":{"contentType":"Text","content":"..."},${RECIPIENTS_EXAMPLE}},"saveToSentItems":true}.`,
      },
      {
        path: "/me/messages",
        method: "post",
        summary: "Create draft message",
        requiredScopes: MAIL_SCOPE,
        description:
          "Create a new email draft in the signed-in person's Drafts folder without sending it. Send it later with the send draft tool.",
      },
      {
        path: "/me/messages/{message-id}",
        method: "patch",
        summary: "Update message",
        requiredScopes: MAIL_SCOPE,
        description:
          "Update a message's properties, such as a draft's subject, body or recipients, or mark it read with {\"isRead\":true}.",
      },
      {
        path: "/me/messages/{message-id}/send",
        method: "post",
        summary: "Send draft",
        requiredScopes: MAIL_SEND_SCOPE,
        description: "Send an existing draft by its id.",
      },
      {
        path: "/me/messages/{message-id}",
        method: "delete",
        summary: "Delete message",
        requiredScopes: MAIL_SCOPE,
        description: "Delete one message by its id; it moves to Deleted Items.",
      },
      {
        path: "/me/messages/{message-id}/reply",
        method: "post",
        summary: "Reply",
        requiredScopes: MAIL_SEND_SCOPE,
        description:
          'Reply to the sender of a message right away. Send {"comment":"..."} with the reply text.',
      },
      {
        path: "/me/messages/{message-id}/replyAll",
        method: "post",
        summary: "Reply all",
        requiredScopes: MAIL_SEND_SCOPE,
        description:
          'Reply to the sender and all recipients of a message right away. Send {"comment":"..."} with the reply text.',
      },
      {
        path: "/me/messages/{message-id}/forward",
        method: "post",
        summary: "Forward",
        requiredScopes: MAIL_SEND_SCOPE,
        description: `Forward a message right away. Send {${RECIPIENTS_EXAMPLE},"comment":"..."}.`,
      },
      {
        path: "/me/messages/{message-id}/createReply",
        method: "post",
        summary: "Create reply draft",
        requiredScopes: MAIL_SCOPE,
        description:
          "Create a draft reply to a message's sender, to edit and then send with the send draft tool.",
      },
      {
        path: "/me/messages/{message-id}/createReplyAll",
        method: "post",
        summary: "Create reply-all draft",
        requiredScopes: MAIL_SCOPE,
        description:
          "Create a draft reply to a message's sender and all recipients, to edit and then send with the send draft tool.",
      },
      {
        path: "/me/messages/{message-id}/createForward",
        method: "post",
        summary: "Create forward draft",
        requiredScopes: MAIL_SCOPE,
        description:
          "Create a draft forward of a message, to add recipients and then send with the send draft tool.",
      },
      {
        path: "/me/messages/{message-id}/move",
        method: "post",
        summary: "Move message",
        requiredScopes: MAIL_SCOPE,
        description:
          'Move a message to another folder. Send {"destinationId":"..."} with a folder id or a well-known name such as inbox, archive or deleteditems. Returns the moved message with its new id.',
      },
      {
        path: "/me/messages/{message-id}/copy",
        method: "post",
        summary: "Copy message",
        requiredScopes: MAIL_SCOPE,
        description:
          'Copy a message to another folder. Send {"destinationId":"..."} with a folder id or a well-known name.',
      },
      {
        path: "/me/messages/{message-id}/attachments",
        method: "get",
        summary: "List attachments",
        requiredScopes: MAIL_SCOPE,
        description:
          "List a message's attachments. File attachments include their content as base64 contentBytes; use $select=id,name,contentType,size to list them without content.",
      },
      {
        path: "/me/messages/{message-id}/attachments/{attachment-id}",
        method: "get",
        summary: "Get attachment",
        requiredScopes: MAIL_SCOPE,
        description:
          "Read one attachment of a message. A file attachment's contentBytes holds its content, base64-encoded.",
      },
      {
        path: "/me/messages/{message-id}/attachments",
        method: "post",
        summary: "Add attachment",
        requiredScopes: MAIL_SCOPE,
        description:
          'Attach a file under 3 MB to a draft. Send {"@odata.type":"#microsoft.graph.fileAttachment","name":"...","contentBytes":"<base64>"}.',
      },
      {
        path: "/me/mailFolders",
        method: "get",
        summary: "List mail folders",
        requiredScopes: MAIL_SCOPE,
        description:
          "List the top-level mail folders with their ids and item counts. Well-known names such as inbox, sentitems, drafts, archive and deleteditems work wherever a folder id is asked for.",
      },
      {
        path: "/me/mailFolders/{mailFolder-id}",
        method: "get",
        summary: "Get mail folder",
        requiredScopes: MAIL_SCOPE,
        description: "Read one mail folder by its id or well-known name, such as inbox.",
      },
      {
        path: "/me/mailFolders/{mailFolder-id}/childFolders",
        method: "get",
        summary: "List child folders",
        requiredScopes: MAIL_SCOPE,
        description: "List the folders inside a mail folder.",
      },
      {
        path: "/me/mailFolders/{mailFolder-id}/messages",
        method: "get",
        summary: "List messages in a folder",
        requiredScopes: MAIL_SCOPE,
        description:
          "List messages in one folder, by its id or a well-known name such as inbox. Filter with $filter, order with $orderby (for example receivedDateTime desc), pick fields with $select, and page with $top and $skip.",
      },
      {
        path: "/me/mailFolders",
        method: "post",
        summary: "Create mail folder",
        requiredScopes: MAIL_SCOPE,
        description: 'Create a top-level mail folder. Send {"displayName":"..."}.',
      },
      {
        path: "/me/mailboxSettings",
        method: "get",
        summary: "Get mailbox settings",
        requiredScopes: MAILBOX_SETTINGS_SCOPE,
        description:
          "Read mailbox settings such as time zone, working hours, language and automatic replies.",
      },
      {
        path: "/me/mailboxSettings",
        method: "patch",
        summary: "Update mailbox settings",
        requiredScopes: MAILBOX_SETTINGS_SCOPE,
        description:
          'Update mailbox settings; send only the settings to change, for example {"automaticRepliesSetting":{"status":"alwaysEnabled","internalReplyMessage":"..."}}.',
      },
    ],
    genericPathScope: { prefixes: OUTLOOK_MAIL_PATH_PREFIXES },
  },
  baseUrl: MICROSOFT_GRAPH_BASE_URL,
  authentication: microsoftOAuth(["Mail.ReadWrite", "Mail.Send", "MailboxSettings.ReadWrite"]),
  facets: mailboxFacets("microsoft-outlook-mail"),
};
