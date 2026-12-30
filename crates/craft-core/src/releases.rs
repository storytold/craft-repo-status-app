//! "Builds" are GitHub releases. Downloads are summed over the assets people
//! actually install (installers, archives, packages), not over checksum lists,
//! signatures, `AppImage` delta files or updater manifests, which are fetched by
//! machines and would inflate the numbers.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Asset {
    pub name: String,
    pub download_count: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct Release {
    pub tag: String,
    pub draft: bool,
    pub prerelease: bool,
    pub published_at: Option<DateTime<Utc>>,
    pub created_at: Option<DateTime<Utc>>,
    /// The commit the release's tag points at.
    pub commit_sha: Option<String>,
    pub commit_at: Option<DateTime<Utc>>,
    pub assets: Vec<Asset>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BuildChannel {
    Stable,
    Nightly,
    Prerelease,
}

impl Release {
    fn channel(&self) -> BuildChannel {
        if self
            .tag
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|part| part.eq_ignore_ascii_case("nightly"))
        {
            BuildChannel::Nightly
        } else if self.prerelease {
            BuildChannel::Prerelease
        } else {
            BuildChannel::Stable
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PublishedBuild {
    pub tag: String,
    pub channel: BuildChannel,
    pub published_at: Option<DateTime<Utc>>,
    pub downloads: u64,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ReleaseSummary {
    pub channel_builds: Vec<PublishedBuild>,
    pub latest_tag: Option<String>,
    pub latest_at: Option<DateTime<Utc>>,
    pub latest_prerelease: bool,
    pub latest_sha: Option<String>,
    pub latest_commit_at: Option<DateTime<Utc>>,
    pub latest_downloads: u64,
    pub total_downloads: u64,
}

/// How [`BuildLag::commits`] was measured.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LagBasis {
    /// The build's commit is on `main`: commits after it, exactly.
    Exact,
    /// The build's commit is off `main` (say, a release branch with a version
    /// bump): commits on `main` since the two split.
    Branched,
    /// No common history with `main`: commits on `main` newer than the
    /// build's commit date.
    ByDate,
}

/// Commits that have landed on `main` since the latest build.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BuildLag {
    pub commits: u64,
    pub basis: LagBasis,
    /// The `main` commit the count starts after, when known: the build's own
    /// commit ([`LagBasis::Exact`]) or the newest `main` commit at or before
    /// the build's commit date ([`LagBasis::ByDate`]).
    pub from_sha: Option<String>,
}

/// Assets that are not something a person downloads to run the app.
pub fn is_counted_asset(name: &str) -> bool {
    const SKIP_SUFFIXES: &[&str] = &[
        ".zsync",
        ".sha256",
        ".sha512",
        ".sha256sum",
        ".sig",
        ".asc",
        ".minisig",
        ".blockmap",
        ".json",
        ".yml",
        ".yaml",
        ".txt",
        ".intoto.jsonl",
    ];
    let n = name.to_ascii_lowercase();
    !(n.starts_with("sha256sums")
        || n.starts_with("checksums")
        || SKIP_SUFFIXES.iter().any(|s| n.ends_with(s)))
}

fn downloads(r: &Release) -> u64 {
    r.assets
        .iter()
        .filter(|a| is_counted_asset(&a.name))
        .map(|a| a.download_count)
        .sum()
}

/// Latest = newest published, non-draft release (prereleases count: they are
/// builds too). Drafts are invisible to users and are ignored entirely.
pub fn summarize_releases(releases: &[Release]) -> ReleaseSummary {
    let published = releases.iter().filter(|r| !r.draft);
    let published_at = |r: &&Release| r.published_at.or(r.created_at);
    let latest = published.clone().max_by_key(published_at);
    let mut channel_builds = Vec::new();
    for channel in [BuildChannel::Stable, BuildChannel::Nightly] {
        if let Some(build) = published
            .clone()
            .filter(|r| r.channel() == channel)
            .max_by_key(published_at)
        {
            channel_builds.push(build);
        }
    }
    // Keep Latest available even when the newest tag is a beta or release candidate.
    if let Some(build) = latest.filter(|r| r.channel() == BuildChannel::Prerelease) {
        channel_builds.push(build);
    }
    ReleaseSummary {
        channel_builds: channel_builds
            .into_iter()
            .map(|r| PublishedBuild {
                tag: r.tag.clone(),
                channel: r.channel(),
                published_at: r.published_at.or(r.created_at),
                downloads: downloads(r),
            })
            .collect(),
        latest_tag: latest.map(|r| r.tag.clone()),
        latest_at: latest.and_then(|r| r.published_at.or(r.created_at)),
        latest_prerelease: latest.is_some_and(|r| r.prerelease),
        latest_sha: latest.and_then(|r| r.commit_sha.clone()),
        latest_commit_at: latest.and_then(|r| r.commit_at),
        latest_downloads: latest.map_or(0, downloads),
        total_downloads: published.map(downloads).sum(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rel(tag: &str, draft: bool, day: u32, assets: &[(&str, u64)]) -> Release {
        Release {
            tag: tag.into(),
            draft,
            prerelease: tag.contains("rc"),
            published_at: (!draft).then(|| format!("2026-10-{day:02}T00:00:00Z").parse().unwrap()),
            created_at: Some(format!("2026-10-{day:02}T00:00:00Z").parse().unwrap()),
            commit_sha: Some(format!("{tag}-sha")),
            commit_at: None,
            assets: assets
                .iter()
                .map(|(n, c)| Asset {
                    name: n.to_string(),
                    download_count: *c,
                })
                .collect(),
        }
    }

    #[test]
    fn filters_machine_assets() {
        assert!(is_counted_asset("photocraft-0.5.0-macos-universal.dmg"));
        assert!(is_counted_asset("photocraft-web-0.5.0.zip"));
        assert!(is_counted_asset("x-linux-x86_64.AppImage"));
        assert!(!is_counted_asset("x-linux-x86_64.AppImage.zsync"));
        assert!(!is_counted_asset("SHA256SUMS.txt"));
        assert!(!is_counted_asset("latest.json"));
        assert!(!is_counted_asset("x.dmg.sig"));
    }

    #[test]
    fn latest_skips_drafts_and_totals_published() {
        let rs = vec![
            rel("v0.4.1", true, 8, &[("a.dmg", 0)]),
            rel(
                "v0.5.0",
                false,
                7,
                &[("a.dmg", 10), ("a.msi", 5), ("SHA256SUMS.txt", 99)],
            ),
            rel(
                "v0.3.0",
                false,
                3,
                &[("a.dmg", 100), ("a.AppImage.zsync", 50)],
            ),
        ];
        let s = summarize_releases(&rs);
        assert_eq!(s.latest_tag.as_deref(), Some("v0.5.0"));
        assert_eq!(s.latest_downloads, 15);
        assert_eq!(s.total_downloads, 115);
        assert_eq!(s.latest_sha.as_deref(), Some("v0.5.0-sha"));
        assert!(!s.latest_prerelease);
    }

    #[test]
    fn channels_keep_the_newest_published_tag_and_its_own_downloads() {
        let nightly = "v0.20.0-nightly.20261217.49947055937.1.g92476e1c4eb0";
        let mut builds = vec![
            rel(nightly, false, 5, &[("app.dmg", 1000), ("app.sig", 800)]),
            rel("v0.19.0", false, 3, &[("app.dmg", 8000)]),
            rel("v0.18.0", false, 1, &[("app.dmg", 9000)]),
            rel("NIGHTLY", false, 2, &[("app.msi", 40)]),
            rel("v0.20.0", true, 7, &[("app.dmg", 10)]),
        ];
        builds[0].prerelease = true;
        let s = summarize_releases(&builds);
        assert_eq!(s.latest_tag.as_deref(), Some(nightly));
        let rows: Vec<_> = s
            .channel_builds
            .iter()
            .map(|b| (b.channel, b.tag.as_str(), b.downloads))
            .collect();
        assert_eq!(
            rows,
            [
                (BuildChannel::Stable, "v0.19.0", 8000),
                (BuildChannel::Nightly, nightly, 1000)
            ]
        );
        assert_eq!(s.total_downloads, 18040);
        builds.push(rel("v0.20.0-rc.1", false, 6, &[]));
        assert_eq!(
            summarize_releases(&builds)
                .channel_builds
                .last()
                .unwrap()
                .channel,
            BuildChannel::Prerelease
        );
    }

    #[test]
    fn prerelease_can_be_latest_and_empty_is_empty() {
        let s = summarize_releases(&[
            rel("v0.1.0", false, 1, &[]),
            rel("v0.2.0-rc.1", false, 2, &[]),
        ]);
        assert_eq!(s.latest_tag.as_deref(), Some("v0.2.0-rc.1"));
        assert!(s.latest_prerelease);
        assert_eq!(summarize_releases(&[]), ReleaseSummary::default());
    }
}
