//! Warm templates: the pool's template, prepared from a branch of a
//! repository and refreshed when the branch moves, at most every so often.
//!
//! A refresh starts a sandbox from the base template, clones the
//! repository at the branch's head where `actions/checkout` will look for
//! it, with as much history as the pool's workflows check out (their
//! `fetch-depth`), runs the prepare command there as the runner's user, and saves the
//! sandbox as a template named `<pool>-<seconds>-<commit>`, where `<pool>`
//! is the pool's key ([`crate::pool::key`]): its name and scale set. New
//! runners start from the newest; the pool's older templates are deleted
//! (their images stay while sandboxes use them). A failed refresh leaves
//! the last good template in use. The clone's token is given to that one
//! command in its environment, never written to the disk the template
//! keeps. The builder takes one of the pool's places ([`crate::room`]),
//! so the pool and its builder never hold more sandboxes than its
//! maximum. A builder no host has room for is asked for again at the next
//! look, not when the next refresh is due.
//!
//! What it finds and does goes to [`crate::metrics`]: a template that
//! falls behind its branch costs time in every job and breaks nothing, so
//! nobody notices it by the jobs.
//!
//! A refresh outlives restarts of compute's control service, which come
//! with every release and cut whatever was streaming through it: the
//! builder is created again (and one made by a create cut short ended), a
//! command keeps running in the builder and is followed again, and the
//! save is asked again or found by its name ([`crate::compute`]). A
//! refresh fails only for what its commands did, or when compute stays
//! away past the time they were given.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context as _, Result, anyhow, bail};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::compute::{Again, CREATE_WITHIN, Compute, Created, NewSandbox, Snapshot, unreachable};
use crate::github::Github;
use crate::metrics::{Metrics, Refreshed, Standing};
use crate::room::Room;

/// The metadata key a template builder's sandbox carries, naming its
/// pool's key.
pub const BUILDER_KEY: &str = "runner-pool-builder";
/// How often the branch's head is read.
pub const LOOK_EVERY: Duration = Duration::from_secs(60);
/// How many hex digits of the commit a template's name keeps.
const COMMIT_DIGITS: usize = 12;
/// How many digits of the seconds a template's name keeps, until 2286.
const SECONDS_DIGITS: usize = 10;
/// The longest name compute gives a template.
const NAME_MAX: usize = 64;

/// Whether the names of the templates of the pool whose key is `pool`
/// fit in compute's.
#[must_use]
pub fn fits(pool: &str) -> bool {
    pool.len() + 1 + SECONDS_DIGITS + 1 + COMMIT_DIGITS <= NAME_MAX
}

/// What to keep warm.
#[derive(Clone, Debug)]
pub struct Settings {
    /// The pool's key ([`crate::pool::key`]), which begins its templates'
    /// names and names its builders.
    pub pool: String,
    /// The template refreshes start from.
    pub base: String,
    /// `owner/repo`.
    pub repo: String,
    /// The branch; `None` is the repository's default.
    pub branch: Option<String>,
    /// Run in the clone, as `user`, with `bash -l -c`.
    pub prepare: String,
    pub user: String,
    /// The runners' work folder: the clone goes to `<work>/<repo>/<repo>`.
    pub work: String,
    /// How many commits of history the clone keeps, as the workflows'
    /// `actions/checkout` `fetch-depth`: 0 is every branch and tag with
    /// all their history, which a checkout of depth 0 then only brings up
    /// to date instead of fetching all of it again.
    pub fetch_depth: u32,
    /// GitHub's web address, which the repository is cloned from.
    pub web: String,
    /// At most one refresh in this long.
    pub every: Duration,
    /// The longest a refresh's clone and prepare may take.
    pub within: Duration,
    /// How often the branch's head is read ([`LOOK_EVERY`]).
    pub look: Duration,
    /// Where it says how the template stands.
    pub metrics: Arc<Metrics>,
}

/// A template of the pool, as its name says.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Ours {
    id: String,
    name: String,
    at: u64,
    commit: String,
}

/// Reads `name` as one of `pool`'s templates: `<pool>-<seconds>-<commit>`.
fn parse(pool: &str, name: &str) -> Option<(u64, String)> {
    let rest = name.strip_prefix(pool)?.strip_prefix('-')?;
    let (at, commit) = rest.split_once('-')?;
    let at = at.parse().ok()?;
    (commit.len() == COMMIT_DIGITS && commit.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| (at, commit.to_owned()))
}

/// `pool`'s templates among `all`, oldest first.
fn ours(pool: &str, all: &[Snapshot]) -> Vec<Ours> {
    let mut found: Vec<Ours> = all
        .iter()
        .filter_map(|snapshot| {
            snapshot.names.iter().find_map(|name| {
                parse(pool, name).map(|(at, commit)| Ours {
                    id: snapshot.id.clone(),
                    name: name.clone(),
                    at,
                    commit,
                })
            })
        })
        .collect();
    found.sort_by(|a, b| (a.at, &a.name).cmp(&(b.at, &b.name)));
    found
}

fn now_s() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

/// The shell script that clones `repo` at `commit` into `dir`, keeping
/// `depth` commits of history, or with 0 every branch and tag in full
/// under the refs `actions/checkout` fetches them to.
fn clone_script(web: &str, repo: &str, commit: &str, dir: &str, depth: u32) -> String {
    let fetch = if depth == 0 {
        format!(
            "git fetch -q --prune --no-recurse-submodules origin \
             '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*'\n\
             git cat-file -e '{commit}^{{commit}}' 2>/dev/null || git fetch -q --no-tags origin {commit}\n"
        )
    } else {
        format!("git fetch -q --no-tags --depth={depth} origin {commit}\n")
    };
    format!(
        "set -euo pipefail\n\
         rm -rf '{dir}'\n\
         mkdir -p '{dir}'\n\
         cd '{dir}'\n\
         git init -q\n\
         git remote add origin '{web}/{repo}'\n\
         {fetch}\
         git checkout -q --detach {commit}\n"
    )
}

/// Keeps the pool's template warm until `stop`, telling `current` each new
/// one. Refreshes only while `leading`, so a standby builds nothing; on
/// taking over it adopts the newest template, which the replica that led
/// before may have made, and refreshes nothing until it has: what it had
/// as a standby may be gone, and a refresh failing then would keep it for
/// as long as refreshes wait. A refresh waits for a place in `room`, is
/// put off when this replica stops leading first, then builds the branch's
/// head as it is once the place is taken; it ends, its builder with it,
/// if this replica stops leading while it builds, since the replica
/// leading next counts no builder of ours among its places.
pub async fn keep(
    settings: Settings,
    github: Arc<Github>,
    compute: Compute,
    room: Room,
    current: watch::Sender<String>,
    mut leading: watch::Receiver<bool>,
    stop: CancellationToken,
) {
    let mut have: Option<Ours> = None;
    let mut tried: Option<u64> = None;
    adopt(&settings, &compute, &current, &mut have, &mut tried).await;
    let mut branch = settings.branch.clone();
    let mut cleared = false;
    loop {
        if *leading.borrow() {
            if !cleared && adopt(&settings, &compute, &current, &mut have, &mut tried).await {
                settings.metrics.stands(match &have {
                    Some(_) => Standing::Unknown,
                    None => Standing::Missing,
                });
                clear_builders(&compute, &settings.pool, None).await;
                cleared = true;
            }
            let due = cleared
                && tried.is_none_or(|at| now_s() >= at.saturating_add(settings.every.as_secs()));
            if due {
                match look(&settings, &github, &mut branch, have.as_ref()).await {
                    Ok(Some(_)) => {
                        let place = tokio::select! {
                            place = room.take() => Some(place),
                            _ = leading.wait_for(|leads| !*leads) => None,
                            () = stop.cancelled() => return,
                        };
                        let Some(place) = place else {
                            continue;
                        };
                        // The head may have moved while the place was
                        // awaited.
                        let commit = look(&settings, &github, &mut branch, have.as_ref())
                            .await
                            .unwrap_or_else(|error| {
                                tracing::warn!(
                                    error = format!("{error:#}"),
                                    "reading the branch's head failed"
                                );
                                None
                            });
                        if let Some(commit) = commit
                            && let Some(made) = renew(
                                &settings,
                                &github,
                                &compute,
                                &commit,
                                &mut tried,
                                &mut leading,
                                &stop,
                            )
                            .await
                        {
                            current.send_replace(made.name.clone());
                            forget_older(&compute, &settings.pool, &made).await;
                            have = Some(made);
                        }
                        if stop.is_cancelled() {
                            return;
                        }
                        drop(place);
                    }
                    Ok(None) => {}
                    Err(error) => tracing::warn!(
                        error = format!("{error:#}"),
                        "reading the branch's head failed"
                    ),
                }
            }
        } else {
            settings.metrics.stands(Standing::Unknown);
            settings.metrics.reads(None);
            cleared = false;
        }
        tokio::select! {
            () = tokio::time::sleep(settings.look) => {}
            () = stop.cancelled() => return,
        }
    }
}

/// Refreshes the template to `commit` in a builder of its own, and says
/// when it was `tried`: not when no builder started, for then nothing was
/// refreshed and the next look asks for one again. `None` when it made
/// none, which leaves the last good one in use.
async fn renew(
    settings: &Settings,
    github: &Github,
    compute: &Compute,
    commit: &str,
    tried: &mut Option<u64>,
    leading: &mut watch::Receiver<bool>,
    stop: &CancellationToken,
) -> Option<Ours> {
    let (refreshed, failed) = match start_builder(settings, compute, leading, stop).await {
        Ok(builder) => {
            *tried = Some(now_s());
            let refreshed =
                refresh(settings, github, compute, &builder, commit, leading, stop).await;
            (refreshed, Refreshed::Failed)
        }
        Err(error) => (
            Err(error.context("starting a template builder")),
            Refreshed::NotStarted,
        ),
    };
    match refreshed {
        Ok(made) => {
            tracing::info!(template = %made.name, "runners start from a fresh warm template");
            settings.metrics.refreshed(Refreshed::Made);
            settings.metrics.stands(Standing::Current { seen: made.at });
            Some(made)
        }
        Err(_) if stop.is_cancelled() => None,
        Err(error) => {
            settings.metrics.refreshed(if *leading.borrow() {
                failed
            } else {
                Refreshed::CutShort
            });
            tracing::warn!(
                error = format!("{error:#}"),
                "refreshing the warm template failed; runners keep the last one"
            );
            None
        }
    }
}

/// Takes the pool's newest template as the one runners start from (the
/// base when it has none), and as the one last made. Keeps what it had
/// when the templates cannot be listed, and says whether they were.
async fn adopt(
    settings: &Settings,
    compute: &Compute,
    current: &watch::Sender<String>,
    have: &mut Option<Ours>,
    tried: &mut Option<u64>,
) -> bool {
    let all = match compute.snapshots().await {
        Ok(all) => all,
        Err(error) => {
            tracing::warn!(
                error = format!("{error:#}"),
                "listing templates failed; runners keep the template they had"
            );
            return false;
        }
    };
    let newest = ours(&settings.pool, &all).pop();
    let name = newest
        .as_ref()
        .map_or_else(|| settings.base.clone(), |newest| newest.name.clone());
    if *current.borrow() != name {
        tracing::info!(template = %name, "runners start from the pool's newest template");
        current.send_replace(name);
    }
    *tried = newest.as_ref().map(|newest| newest.at);
    *have = newest;
    true
}

/// The branch's head, when no template has it yet, and tells the metrics
/// how the template in use stands to it, or that it could not be read.
async fn look(
    settings: &Settings,
    github: &Github,
    branch: &mut Option<String>,
    have: Option<&Ours>,
) -> Result<Option<String>> {
    let read = head(settings, github, branch).await;
    settings.metrics.reads(Some(read.is_ok()));
    let (name, head) = read?;
    let Some(have) = have else {
        return Ok(Some(head));
    };
    if head.starts_with(&have.commit) {
        settings.metrics.stands(Standing::Current { seen: now_s() });
        return Ok(None);
    }
    let behind = behind(settings, github, &name, have).await;
    settings.metrics.stands(behind);
    Ok(Some(head))
}

/// The branch's name, found and kept when not given, and its head.
async fn head(
    settings: &Settings,
    github: &Github,
    branch: &mut Option<String>,
) -> Result<(String, String)> {
    let name = if let Some(name) = branch {
        name.clone()
    } else {
        let found = github.default_branch(&settings.repo).await?;
        *branch = Some(found.clone());
        found
    };
    let head = github.branch_head(&settings.repo, &name).await?;
    Ok((name, head))
}

/// Since when `have` lacks a commit `branch` has: from the first commit
/// after it, which stays the first until there is another template. When
/// GitHub names no such commit (one pushed later than it was made), or
/// more than it lists at once, or refuses to say, from the earliest it can
/// be: when the template was last seen to have the head, or its own time.
/// Refused, it is asked again at the next look.
async fn behind(settings: &Settings, github: &Github, branch: &str, have: &Ours) -> Standing {
    let earliest = match settings.metrics.standing() {
        known @ Standing::Behind { known: true, .. } => return known,
        Standing::Behind { since, .. } => since,
        Standing::Current { seen } => seen.max(have.at),
        Standing::Unknown | Standing::Missing => have.at,
    };
    let first = github
        .first_commit_since(&settings.repo, branch, have.at)
        .await;
    if let Err(error) = &first {
        tracing::warn!(
            error = format!("{error:#}"),
            "reading what the warm template lacks failed"
        );
    }
    let known = first.is_ok();
    let since = first.ok().flatten().map_or(earliest, |at| at.max(earliest));
    Standing::Behind { since, known }
}

/// Ends the pool's builders other than `kept`: those a stopped service
/// left behind, or one a create cut short made after all.
async fn clear_builders(compute: &Compute, pool: &str, kept: Option<&str>) {
    match compute.list(&[(BUILDER_KEY, pool)]).await {
        Ok(found) => {
            for builder in found
                .into_iter()
                .filter(|builder| Some(builder.id.as_str()) != kept)
            {
                tracing::info!(sandbox = %builder.id, "a template builder left behind goes");
                if let Err(error) = compute.kill(&builder.id).await {
                    tracing::warn!(error = format!("{error:#}"), "killing a builder failed");
                }
            }
        }
        Err(error) => tracing::warn!(error = format!("{error:#}"), "listing builders failed"),
    }
}

/// Prepares a template at `commit` in `builder` and saves it, unless this
/// replica stops leading or is stopped first. The builder goes either way.
/// Saving is never cut short: the template it makes is whole, and the
/// replica leading next adopts it.
async fn refresh(
    settings: &Settings,
    github: &Github,
    compute: &Compute,
    builder: &Created,
    commit: &str,
    leading: &mut watch::Receiver<bool>,
    stop: &CancellationToken,
) -> Result<Ours> {
    let short = &commit[..COMMIT_DIGITS];
    let at = now_s();
    let name = format!("{}-{at}-{short}", settings.pool);
    tracing::info!(%commit, template = %name, "preparing a warm template");
    let prepared = tokio::select! {
        prepared = prepare(settings, github, compute, builder, commit) => prepared,
        _ = leading.wait_for(|leads| !*leads) => Err(anyhow!("this replica stopped leading")),
        () = stop.cancelled() => Err(anyhow!("stopping")),
    };
    let made = match prepared {
        Ok(()) if *leading.borrow() && !stop.is_cancelled() => {
            compute.snapshot(&builder.id, &name).await
        }
        Ok(()) => Err(anyhow!("this replica stopped leading, or is stopping")),
        Err(error) => Err(error),
    };
    if let Err(error) = compute.kill(&builder.id).await {
        tracing::warn!(sandbox = %builder.id, error = format!("{error:#}"), "killing a template builder failed");
    }
    let snapshot = made?;
    Ok(Ours {
        id: snapshot.id,
        name,
        at,
        commit: short.into(),
    })
}

/// Creates a builder, again while compute cannot be reached or cuts the
/// answer short, as while its control service restarts. A create cut
/// short may have made a builder after all: once one is made, any other
/// builder of the pool goes.
async fn start_builder(
    settings: &Settings,
    compute: &Compute,
    leading: &mut watch::Receiver<bool>,
    stop: &CancellationToken,
) -> Result<Created> {
    if !*leading.borrow() {
        bail!("this replica no longer leads");
    }
    let new = NewSandbox {
        template: settings.base.clone(),
        timeout_s: settings.within.as_secs() + 45 * 60,
        metadata: BTreeMap::from([(BUILDER_KEY.into(), settings.pool.clone())]),
        env: BTreeMap::new(),
    };
    let deadline = tokio::time::Instant::now() + CREATE_WITHIN;
    let mut again = Again::default();
    let mut cut_short = false;
    loop {
        match compute.create(&new).await {
            Ok(builder) => {
                if cut_short {
                    clear_builders(compute, &settings.pool, Some(&builder.id)).await;
                }
                return Ok(builder);
            }
            Err(error) if unreachable(&error) => {
                tracing::warn!(
                    error = format!("{error:#}"),
                    "creating a template builder was cut short; creating it again"
                );
                cut_short = true;
                let due = tokio::select! {
                    due = again.wait(deadline) => due,
                    _ = leading.wait_for(|leads| !*leads) => false,
                    () = stop.cancelled() => false,
                };
                if !due {
                    return Err(error);
                }
            }
            Err(error) => return Err(error),
        }
    }
}

/// Clones the repository at `commit` in `builder`, runs the prepare command
/// there and writes the disk out.
async fn prepare(
    settings: &Settings,
    github: &Github,
    compute: &Compute,
    builder: &Created,
    commit: &str,
) -> Result<()> {
    let started = tokio::time::Instant::now();
    let repo_name = settings.repo.rsplit('/').next().unwrap_or(&settings.repo);
    let dir = format!(
        "{}/{repo_name}/{repo_name}",
        settings.work.trim_end_matches('/')
    );
    let web = settings.web.trim_end_matches('/');
    let credential = STANDARD.encode(format!("x-access-token:{}", github.token().await?));
    let secret_env = BTreeMap::from([
        ("GIT_CONFIG_COUNT".to_owned(), "1".to_owned()),
        (
            "GIT_CONFIG_KEY_0".to_owned(),
            format!("http.{web}/.extraheader"),
        ),
        (
            "GIT_CONFIG_VALUE_0".to_owned(),
            format!("AUTHORIZATION: basic {credential}"),
        ),
    ]);
    let cloned = compute
        .run(
            builder,
            &settings.user,
            &clone_script(web, &settings.repo, commit, &dir, settings.fetch_depth),
            &secret_env,
            settings.within,
        )
        .await
        .context("cloning the repository")?;
    if cloned.exit_code != 0 {
        bail!(
            "cloning the repository exited {}:\n{}",
            cloned.exit_code,
            cloned.tail
        );
    }
    if !settings.prepare.trim().is_empty() {
        let left = settings.within.saturating_sub(started.elapsed());
        let script = format!("cd '{dir}' && {}", settings.prepare);
        let prepared = compute
            .run(builder, &settings.user, &script, &BTreeMap::new(), left)
            .await
            .context("running the prepare command")?;
        if prepared.exit_code != 0 {
            bail!(
                "the prepare command exited {}:\n{}",
                prepared.exit_code,
                prepared.tail
            );
        }
    }
    let synced = compute
        .run(
            builder,
            "root",
            "sync",
            &BTreeMap::new(),
            Duration::from_secs(300),
        )
        .await
        .context("writing the disk out")?;
    if synced.exit_code != 0 {
        bail!("sync exited {}", synced.exit_code);
    }
    Ok(())
}

/// Deletes the pool's templates older than `kept`.
async fn forget_older(compute: &Compute, pool: &str, kept: &Ours) {
    let all = match compute.snapshots().await {
        Ok(all) => all,
        Err(error) => {
            tracing::warn!(
                error = format!("{error:#}"),
                "listing templates failed; older ones stay until the next refresh"
            );
            return;
        }
    };
    for older in ours(pool, &all)
        .into_iter()
        .filter(|older| older.id != kept.id && older.at <= kept.at)
    {
        tracing::info!(template = %older.name, "an older warm template goes");
        if let Err(error) = compute.delete_template(&older.id).await {
            tracing::warn!(template = %older.name, error = format!("{error:#}"), "deleting an older template failed");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(id: &str, names: &[&str]) -> Snapshot {
        Snapshot {
            id: id.into(),
            names: names.iter().map(|&name| name.into()).collect(),
        }
    }

    #[test]
    fn a_pools_templates_are_read_from_their_names_oldest_first() {
        let all = [
            snapshot("a", &["ci-200-0123456789ab"]),
            snapshot("b", &["ci-100-ba9876543210"]),
            snapshot("c", &["ci-gpu-300-0123456789ab"]),
            snapshot("d", &["ci-300-short"]),
            snapshot("e", &["other"]),
            snapshot("f", &["cix-400-0123456789ab"]),
        ];
        let found = ours("ci", &all);
        let ids: Vec<&str> = found.iter().map(|ours| ours.id.as_str()).collect();
        assert_eq!(ids, ["b", "a"]);
        assert_eq!(found[1].commit, "0123456789ab");
        assert_eq!(found[1].at, 200);
        assert_eq!(ours("ci-gpu", &all).len(), 1);
    }

    #[test]
    fn template_names_fit_while_the_pools_key_is_at_most_40_long() {
        assert!(fits(&"a".repeat(40)));
        assert!(!fits(&"a".repeat(41)));
        let latest: u64 = 9_999_999_999;
        let name = format!("{}-{latest}-{}", "a".repeat(40), "b".repeat(COMMIT_DIGITS));
        assert_eq!(name.len(), NAME_MAX);
    }

    #[test]
    fn the_clone_takes_its_token_from_the_environment_alone() {
        let script = clone_script(
            "https://github.com",
            "acme/web",
            &"a".repeat(40),
            "/home/runner/_work/web/web",
            1,
        );
        assert!(script.contains("git remote add origin 'https://github.com/acme/web'"));
        assert!(script.contains(&format!("--depth=1 origin {}", "a".repeat(40))));
        assert!(!script.to_lowercase().contains("token"));
        assert!(!script.contains("config "));
    }

    #[test]
    fn a_clone_of_depth_0_keeps_every_branch_and_tag_where_checkout_fetches_them() {
        let commit = "a".repeat(40);
        let script = clone_script(
            "https://github.com",
            "acme/web",
            &commit,
            "/home/runner/_work/web/web",
            0,
        );
        assert!(!script.contains("--depth"));
        assert!(script.contains(
            "fetch -q --prune --no-recurse-submodules origin \
             '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*'"
        ));
        assert!(script.contains(&format!("git cat-file -e '{commit}^{{commit}}'")));
        assert!(script.ends_with(&format!("git checkout -q --detach {commit}\n")));
        assert!(!script.to_lowercase().contains("token"));
    }

    #[test]
    fn a_clone_keeps_the_depth_it_is_given() {
        let script = clone_script("https://github.com", "acme/web", &"b".repeat(40), "/w", 50);
        assert!(script.contains(&format!("--no-tags --depth=50 origin {}", "b".repeat(40))));
    }
}
