import {
  SlackBotProviderError,
  boundedInt,
  boundedSlackString,
  nullableBoundedSlackString,
  requiredSlackString,
  slackArray,
  slackRecord,
} from "../api";
import { type SlackHomeBlock, validateSlackHomeBlocks } from "../messages";
import { projectChannel, projectSlackTaskPolicyUser, projectUser } from "../projections";
import { SlackBotTransport, type SlackCallAuthority, responseCursor } from "./transport";

const MAX_CHANNEL_PAGE = 200;

const MAX_USER_PAGE = 200;

/** Channels, people, direct messages and the views Slack shows them. @internal */
export class SlackBotDirectory extends SlackBotTransport {
  async listChannels(input: { limit?: number; cursor?: string } = {}) {
    return await this.withAudit("channels.list", async (headers) => {
      const payload = await this.call(headers, "conversations.list", {
        types: "public_channel,private_channel",
        exclude_archived: "true",
        limit: String(boundedInt(input.limit, MAX_CHANNEL_PAGE, 100)),
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      return {
        channels: slackArray(payload.channels)
          .map(projectChannel)
          .filter((channel): channel is NonNullable<typeof channel> => channel !== null),
        nextCursor: responseCursor(payload),
      };
    });
  }

  async verifyChannelAccess(channelId: string) {
    const headers = await this.headersFor("channel_history.read");
    return await this.requireMemberChannel(headers, channelId);
  }

  /**
   * Whether the bot itself is in a conversation. Slack shows a direct
   * conversation only to who is in it, and leaves `is_member` out for some, so
   * seeing one is the proof. Throws when Slack doesn't say.
   */
  async takesPartInConversation(channelId: string): Promise<boolean> {
    const headers = await this.headersFor("channel_history.read");
    try {
      const payload = await this.call(headers, "conversations.info", { channel: channelId });
      const channel = slackRecord(payload.channel);
      if (!channel) throw new SlackBotProviderError("invalid_response");
      return channel.is_member !== false;
    } catch (error) {
      if (
        error instanceof SlackBotProviderError &&
        (error.code === "channel_not_found" || error.code === "not_in_channel")
      ) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Replace one Slack user's private App Home view. `views.publish` is a
   * naturally convergent replace operation: Slack event retries may safely
   * repeat the exact bounded view without creating duplicate provider state.
   */
  async publishHomeView(input: { userId: string; blocks: SlackHomeBlock[]; hash?: string | null }) {
    const userId = requiredSlackString(input.userId, "user_id");
    const blocks = validateSlackHomeBlocks(input.blocks);
    const hash = input.hash ? requiredSlackString(input.hash, "hash") : null;
    return await this.withAudit("home.publish", async (headers) => {
      const payload = await this.call(headers, "views.publish", {
        user_id: userId,
        view: JSON.stringify({ type: "home", blocks }),
        ...(hash ? { hash } : {}),
      });
      return {
        viewId: requiredSlackString(slackRecord(payload.view)?.id, "view.id"),
      };
    });
  }

  /**
   * Open a modal for the person whose click or command carried `triggerId`.
   * Slack accepts a trigger once, within three seconds, so this is never
   * retried; the caller falls back to a plain reply.
   */
  async openView(input: { triggerId: string; view: Record<string, unknown> }) {
    const triggerId = requiredSlackString(input.triggerId, "trigger_id");
    const view = JSON.stringify(input.view);
    if (Buffer.byteLength(view, "utf8") > 48 * 1024) {
      throw new RangeError("Slack modal exceeds the supported byte size");
    }
    return await this.withAudit("view.open", async (headers) => {
      const payload = await this.call(headers, "views.open", { trigger_id: triggerId, view });
      return { viewId: requiredSlackString(slackRecord(payload.view)?.id, "view.id") };
    });
  }

  /** The channel id of the bot's direct message with one person. */
  async openDirectMessage(userId: string) {
    const user = requiredSlackString(userId, "user_id");
    return await this.withAudit("dm.open", (headers) => this.openConversationWith(headers, user));
  }

  protected async openConversationWith(headers: SlackCallAuthority, user: string) {
    const opened = await this.call(headers, "conversations.open", { users: user });
    return { channelId: requiredSlackString(slackRecord(opened.channel)?.id, "channel.id") };
  }

  /**
   * Check a person an agent writes to. Only people in this Slack workspace:
   * apps, bots, deactivated people and people from other organizations
   * (Slack Connect) are refused, before any conversation is opened.
   */
  async requireMessageableMember(userId: string) {
    const user = requiredSlackString(userId, "user_id");
    return await this.withAudit("users.list", async (headers) => {
      const payload = await this.call(headers, "users.info", { user });
      const record = slackRecord(payload.user);
      const member = projectSlackTaskPolicyUser(payload.user, this.metadata.slackTeamId);
      if (!record || !member || member.id !== user) {
        throw new SlackBotProviderError("user_not_found");
      }
      if (record.is_bot === true || record.is_app_user === true || user === "USLACKBOT") {
        throw new Error(`${user} is an app or bot in Slack; the bot only messages people.`);
      }
      if (record.deleted === true) {
        throw new Error(`${user} is deactivated in Slack.`);
      }
      // Enterprise Grid names a person's home workspace in team_id and every
      // workspace they belong to in enterprise_user.teams.
      const enterpriseTeams = slackRecord(record.enterprise_user)?.teams;
      const gridMember =
        record.is_external !== true &&
        Array.isArray(enterpriseTeams) &&
        enterpriseTeams.includes(this.metadata.slackTeamId);
      // Unknown counts as outside: Slack names the team of every person it returns.
      if ((member.isExternal !== false && !gridMember) || record.is_stranger === true) {
        throw new Error(
          `${user} is not a member of this Slack workspace (for example a Slack Connect user); the bot only messages its own members.`,
        );
      }
      const profile = slackRecord(record.profile);
      return {
        userId: user,
        // Shown on the send approval card.
        name:
          boundedSlackString(profile?.real_name, 256) ||
          boundedSlackString(profile?.display_name, 256) ||
          boundedSlackString(record.name, 256) ||
          null,
      };
    });
  }

  async slackTaskPolicyFacts(channelId: string, userId: string) {
    return await this.withAudit("channel_history.read", async (headers) => {
      const conversation = await this.requireMemberChannel(headers, channelId);
      const governed =
        conversation.isShared ||
        conversation.isExternallyShared ||
        conversation.isOrgShared ||
        conversation.isPendingExternallyShared ||
        conversation.isMpim;
      if (!governed) return { conversation, initiator: null };
      const payload = await this.call(headers, "users.info", { user: userId });
      const initiator = projectSlackTaskPolicyUser(payload.user, this.metadata.slackTeamId);
      if (!initiator || initiator.id !== userId) {
        throw new SlackBotProviderError("slack_task_initiator_unavailable");
      }
      return { conversation, initiator };
    });
  }

  /**
   * Live facts for someone asking an open Slack agent: the conversation, and
   * who they are in Slack from `users.info` (always read, unlike the task
   * policy). Guest and external facts are null when Slack did not say, so a
   * caller can fail closed.
   */
  async slackOpenAgentAskerFacts(channelId: string, userId: string) {
    return await this.withAudit("channel_history.read", async (headers) => {
      const conversation = await this.requireMemberChannel(headers, channelId);
      const payload = await this.call(headers, "users.info", { user: userId });
      const user = slackRecord(payload.user);
      const asker = projectSlackTaskPolicyUser(payload.user, this.metadata.slackTeamId);
      if (!asker || asker.id !== userId) {
        throw new SlackBotProviderError("slack_task_initiator_unavailable");
      }
      return {
        conversation,
        asker: {
          ...asker,
          isBot: user?.is_bot === true || user?.is_app_user === true,
          deleted: user?.deleted === true,
          isStranger: user?.is_stranger === true,
        },
      };
    });
  }

  /**
   * One Slack person's profile facts for update messages: time zone, and
   * whether they are deactivated, a guest, external or an app. On the app's
   * own user, `apiAppId` names the installed Slack app.
   */
  async userProfileFacts(userId: string) {
    return await this.withAudit("users.list", async (headers) => {
      const payload = await this.call(headers, "users.info", { user: userId });
      const user = slackRecord(payload.user);
      const policy = projectSlackTaskPolicyUser(payload.user, this.metadata.slackTeamId);
      if (!user || !policy || policy.id !== userId) {
        throw new SlackBotProviderError("user_not_found");
      }
      const tzOffset = user.tz_offset;
      return {
        id: policy.id,
        tz: nullableBoundedSlackString(user.tz, 128),
        tzOffset:
          typeof tzOffset === "number" && Number.isInteger(tzOffset) && Math.abs(tzOffset) <= 86_400
            ? tzOffset
            : null,
        deleted: user.deleted === true,
        isBot: user.is_bot === true || user.id === "USLACKBOT",
        // Unknown counts as excluded: update messages only go to people
        // Slack says are full members of this team.
        isGuest: policy.isGuest !== false,
        isExternal: policy.isExternal !== false || user.is_stranger === true,
        apiAppId: nullableBoundedSlackString(slackRecord(user.profile)?.api_app_id, 64),
      };
    });
  }

  /**
   * Names for people a message mentions, so the request reads "@Sam" rather
   * than "<@U0123>": the Slack display name, else the real name, else the
   * username. Best effort: someone Slack doesn't return is left out.
   */
  async userDisplayNames(userIds: readonly string[]) {
    return await this.withAudit("users.list", async (headers) => {
      const looked = await Promise.all(
        userIds.map(async (userId) => {
          try {
            const payload = await this.call(headers, "users.info", { user: userId });
            const user = projectUser(payload.user);
            const name = user?.displayName || user?.realName || user?.name;
            return user?.id === userId && name ? { id: userId, name } : null;
          } catch {
            // Shown as written.
            return null;
          }
        }),
      );
      return { names: looked.filter((entry) => entry !== null) };
    });
  }

  /**
   * How a Slack account is named when someone confirms linking it to
   * themselves: "@Kari (Kari Nordmann, kari.n) in Acme Slack". Display and
   * real names are chosen by their owner, so the username, unique in this
   * Slack workspace, is included too. Null when Slack doesn't return the user.
   */
  async userLinkLabel(userId: string) {
    return await this.withAudit("users.list", async (headers) => {
      const payload = await this.call(headers, "users.info", { user: userId });
      const user = projectUser(payload.user);
      const primary = user?.id === userId && (user.displayName || user.realName || user.name);
      if (!user || !primary) return { label: null };
      const others = [...new Set([user.realName, user.name])].filter(
        (name) => name && name !== primary,
      );
      const label = `@${primary}${others.length > 0 ? ` (${others.join(", ")})` : ""} in ${
        this.metadata.slackTeamName
      } Slack`;
      return { label: label.slice(0, 256) };
    });
  }

  async listUsers(input: { limit?: number; cursor?: string } = {}) {
    return await this.withAudit("users.list", async (headers) => {
      const payload = await this.call(headers, "users.list", {
        limit: String(boundedInt(input.limit, MAX_USER_PAGE, 100)),
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      return {
        users: slackArray(payload.members)
          .map(projectUser)
          .filter((user): user is NonNullable<typeof user> => user !== null),
        nextCursor: responseCursor(payload),
      };
    });
  }
}
