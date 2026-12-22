import {
  assertPositiveInteger,
  assertSha,
  assertTimestamp,
  invariant,
  record,
} from "./assertions.mjs";
import { repositoryPath } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT } from "./contract.mjs";
import { assertIdentity } from "./github.mjs";

export function releaseHeadTagName(headSha) {
  return `${RELEASE_AUTOMATION_CONTRACT.releaseHeadTagPrefix}${assertSha(
    headSha,
    "release head SHA",
  )}`;
}

export function assertReleaseHeadRef(value, headSha) {
  const tag = releaseHeadTagName(headSha);
  invariant(value?.ref === `refs/tags/${tag}`, "release head evidence ref changed");
  invariant(
    value?.object?.type === "commit",
    "release head evidence ref is not a direct commit ref",
  );
  invariant(
    assertSha(value.object.sha, "release head evidence ref SHA") === headSha,
    "release head evidence ref points to another commit",
  );
  return tag;
}

export async function ensureReleaseHeadRef(api, headSha) {
  const tag = releaseHeadTagName(headSha);
  const path = repositoryPath(`/git/ref/tags/${tag}`);
  const existing = await api.getOptional(path);
  if (existing === null) {
    return createReleaseHeadRef(api, headSha);
  } else {
    assertReleaseHeadRef(existing, headSha);
  }
  const terminal = await api.get(path);
  assertReleaseHeadRef(terminal, headSha);
  return { name: tag, ref: `refs/tags/${tag}`, sha: headSha };
}

export async function createReleaseHeadRef(api, headSha) {
  const tag = releaseHeadTagName(headSha);
  const path = repositoryPath(`/git/ref/tags/${tag}`);
  await api.postAllowing(
    repositoryPath("/git/refs"),
    {
      ref: `refs/tags/${tag}`,
      sha: headSha,
    },
    [409, 422],
  );
  const terminal = await api.get(path);
  assertReleaseHeadRef(terminal, headSha);
  return { name: tag, ref: `refs/tags/${tag}`, sha: headSha };
}

function releaseHeadReleaseName(headSha) {
  return `${RELEASE_AUTOMATION_CONTRACT.releaseHeadReleaseNamePrefix}${assertSha(
    headSha,
    "release head SHA",
  )}`;
}

export function assertReleaseHeadRelease(value, headSha) {
  const release = record(value, "release head immutable release");
  const id = assertPositiveInteger(release.id, "release head immutable release ID");
  const tagName = releaseHeadTagName(headSha);
  invariant(release.tag_name === tagName, "release head immutable release tag changed");
  invariant(
    release.name === releaseHeadReleaseName(headSha),
    "release head immutable release name changed",
  );
  invariant(
    release.draft === false && release.prerelease === true && release.immutable === true,
    "release head evidence is not a published immutable prerelease",
  );
  assertIdentity(
    release.author,
    RELEASE_AUTOMATION_CONTRACT.versionAuthor,
    "release head immutable release author",
  );
  const publishedAt = new Date(
    assertTimestamp(release.published_at, "release head immutable release publication time"),
  ).toISOString();
  const url =
    `${RELEASE_AUTOMATION_CONTRACT.serverUrl}/${RELEASE_AUTOMATION_CONTRACT.repository}` +
    `/releases/tag/${tagName}`;
  invariant(release.html_url === url, "release head immutable release URL changed");
  return {
    id,
    tagName,
    name: releaseHeadReleaseName(headSha),
    immutable: true,
    draft: false,
    prerelease: true,
    authorId: RELEASE_AUTOMATION_CONTRACT.versionAuthor.id,
    authorLogin: RELEASE_AUTOMATION_CONTRACT.versionAuthor.login,
    authorType: RELEASE_AUTOMATION_CONTRACT.versionAuthor.type,
    publishedAt,
    url,
  };
}

export async function ensureReleaseHeadRelease(api, headSha) {
  const tagName = releaseHeadTagName(headSha);
  const path = repositoryPath(`/releases/tags/${tagName}`);
  const existing = await api.getOptional(path);
  if (existing === null) {
    return createReleaseHeadRelease(api, headSha);
  } else {
    assertReleaseHeadRelease(existing, headSha);
  }
  return assertReleaseHeadRelease(await api.get(path), headSha);
}

export async function createReleaseHeadRelease(api, headSha) {
  const tagName = releaseHeadTagName(headSha);
  const path = repositoryPath(`/releases/tags/${tagName}`);
  await api.postAllowing(
    repositoryPath("/releases"),
    {
      tag_name: tagName,
      name: releaseHeadReleaseName(headSha),
      body:
        `Provider-retained exact release-source head ${headSha}. ` +
        "This prerelease exists only as immutable source-retention evidence.",
      draft: false,
      prerelease: true,
      make_latest: "false",
    },
    [409, 422],
  );
  return assertReleaseHeadRelease(await api.get(path), headSha);
}
