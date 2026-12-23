//! Parsers for YouTube InnerTube JSON responses (`browse`, `search`, `next`, `player`, `account_menu`, `json3` captions).
//! Supports both modern `lockupViewModel` / `pageHeaderViewModel` and classic `*Renderer` nodes.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtUser {
    pub channel_id: Option<String>,
    pub name: String,
    pub handle: Option<String>,
    pub avatar: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtVideoItem {
    pub id: String,
    pub title: String,
    pub channel_name: String,
    pub channel_id: Option<String>,
    pub channel_avatar: Option<String>,
    pub duration_sec: u32,
    pub thumbnail: String,
    pub views_text: Option<String>,
    pub published_text: Option<String>,
    pub is_live: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtPlaylistItem {
    pub id: String,
    pub title: String,
    pub channel_name: Option<String>,
    pub count_text: Option<String>,
    pub thumbnail: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtChannelItem {
    pub id: String,
    pub name: String,
    pub handle: Option<String>,
    pub subscribers_text: Option<String>,
    pub avatar: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtChip {
    pub id: String,
    pub label: String,
    pub selected: bool,
    pub continuation: Option<String>,
    pub query_fallback: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtShelf {
    pub title: String,
    pub items: Vec<YtVideoItem>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtHomeFeed {
    pub chips: Vec<YtChip>,
    pub active_chip: String,
    pub shelves: Vec<YtShelf>,
    pub items: Vec<YtVideoItem>,
    pub continuation: Option<String>,
    pub signed_in: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtSearchResults {
    pub videos: Vec<YtVideoItem>,
    pub playlists: Vec<YtPlaylistItem>,
    pub channels: Vec<YtChannelItem>,
    pub continuation: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtSectionResponse {
    pub title: String,
    pub subtitle: Option<String>,
    pub avatar: Option<String>,
    pub banner: Option<String>,
    pub subscribed: Option<bool>,
    pub videos: Vec<YtVideoItem>,
    pub playlists: Vec<YtPlaylistItem>,
    pub chips: Vec<YtChip>,
    pub continuation: Option<String>,
    pub signed_in: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SectionHeaderInfo {
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub avatar: Option<String>,
    pub banner: Option<String>,
    pub subscribed: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtChapter {
    pub title: String,
    pub start_sec: u32,
    pub thumbnail: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtCaptionTrack {
    pub language_code: String,
    pub name: String,
    pub base_url: String,
    pub is_auto: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtCaptionWord {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtCaptionLine {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub words: Vec<YtCaptionWord>,
}

pub fn valid_video_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn valid_playlist_or_browse_id(id: &str) -> bool {
    (2..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'@'))
}

pub fn text_of(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        let t = s.trim();
        return (!t.is_empty()).then(|| t.to_owned());
    }
    if let Some(s) = v["simpleText"].as_str() {
        let t = s.trim();
        return (!t.is_empty()).then(|| t.to_owned());
    }
    if let Some(s) = v["content"].as_str() {
        let t = s.trim();
        return (!t.is_empty()).then(|| t.to_owned());
    }
    if let Some(runs) = v["runs"].as_array() {
        let joined: String = runs
            .iter()
            .filter_map(|r| r["text"].as_str())
            .collect::<Vec<_>>()
            .join("");
        let t = joined.trim();
        if !t.is_empty() {
            return Some(t.to_owned());
        }
    }
    None
}

pub fn clean_https_img(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let with_scheme = if let Some(rest) = trimmed.strip_prefix("//") {
        format!("https://{rest}")
    } else {
        trimmed.to_owned()
    };
    let u = url::Url::parse(&with_scheme).ok()?;
    (u.scheme() == "https" && u.host_str().is_some()).then(|| u.to_string())
}

fn best_thumb_from_array(arr: &[Value]) -> Option<String> {
    arr.iter()
        .rev()
        .find_map(|item| item["url"].as_str().and_then(clean_https_img))
}

pub fn best_thumbnail(v: &Value, fallback_video_id: Option<&str>) -> String {
    if let Some(arr) = v["thumbnails"].as_array() {
        if let Some(url) = best_thumb_from_array(arr) {
            return url;
        }
    }
    if let Some(arr) = v["sources"].as_array() {
        if let Some(url) = best_thumb_from_array(arr) {
            return url;
        }
    }
    if let Some(vid) = fallback_video_id {
        return format!("https://i.ytimg.com/vi/{vid}/hqdefault.jpg");
    }
    String::new()
}

pub fn parse_duration_text(raw: &str) -> u32 {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return 0;
    }
    let parts: Option<Vec<u32>> = trimmed
        .split(':')
        .map(|seg| seg.trim().parse::<u32>().ok())
        .collect();
    let Some(nums) = parts else {
        return 0;
    };
    match nums.as_slice() {
        [m, s] => m.saturating_mul(60).saturating_add(*s),
        [h, m, s] => h
            .saturating_mul(3600)
            .saturating_add(m.saturating_mul(60))
            .saturating_add(*s),
        _ => 0,
    }
}

fn looks_like_stats_or_date(s: &str) -> bool {
    let lower = s.to_lowercase();
    lower.contains("просмотр")
        || lower.contains("views")
        || lower.contains("назад")
        || lower.contains("ago")
        || lower.contains("зрител")
        || lower.contains("watching")
        || lower.contains("премьер")
        || lower.contains("стрим")
}

pub fn parse_lockup_video(lockup: &Value) -> Option<YtVideoItem> {
    let content_type = lockup["contentType"].as_str().unwrap_or("");
    if content_type != "LOCKUP_CONTENT_TYPE_VIDEO" && !content_type.is_empty() {
        return None;
    }
    let id = lockup["contentId"].as_str()?.trim();
    if !valid_video_id(id) {
        return None;
    }
    let meta = &lockup["metadata"]["lockupMetadataViewModel"];
    let title = text_of(&meta["title"])?;

    let thumb_vm = &lockup["contentImage"]["thumbnailViewModel"];
    let thumbnail = best_thumbnail(&thumb_vm["image"], Some(id));

    let mut duration_sec = 0u32;
    let mut is_live = false;
    if let Some(overlays) = thumb_vm["overlays"].as_array() {
        for ov in overlays {
            if let Some(badges) = ov["thumbnailBottomOverlayViewModel"]["badges"].as_array() {
                for b in badges {
                    let bvm = &b["thumbnailBadgeViewModel"];
                    if bvm["badgeStyle"].as_str() == Some("THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE") {
                        is_live = true;
                    }
                    if let Some(t) = bvm["text"].as_str() {
                        let parsed = parse_duration_text(t);
                        if parsed > 0 {
                            duration_sec = parsed;
                        } else {
                            let lower = t.to_lowercase();
                            if lower.contains("эфир") || lower.trim() == "live" {
                                is_live = true;
                            }
                        }
                    }
                }
            }
        }
    }

    let avatar_vm = &meta["image"]["decoratedAvatarViewModel"];
    let channel_avatar = avatar_vm["avatar"]["avatarViewModel"]["image"]["sources"]
        .as_array()
        .and_then(|arr| best_thumb_from_array(arr));
    let channel_id = avatar_vm["rendererContext"]["commandContext"]["onTap"]["innertubeCommand"]
        ["browseEndpoint"]["browseId"]
        .as_str()
        .filter(|s| valid_playlist_or_browse_id(s))
        .map(str::to_owned);

    let mut channel_name = String::new();
    let mut views_text = None;
    let mut published_text = None;
    if let Some(rows) = meta["metadata"]["contentMetadataViewModel"]["metadataRows"].as_array() {
        if rows.len() == 1 {
            // On Channel pages YouTube omits the channel-name row and places `[views, published]` in row 0.
            if let Some(parts) = rows[0]["metadataParts"].as_array() {
                let first_txt = parts.first().and_then(|p| text_of(&p["text"]));
                if parts.len() >= 2
                    || first_txt
                        .as_deref()
                        .is_some_and(looks_like_stats_or_date)
                {
                    for (idx, part) in parts.iter().enumerate() {
                        if let Some(txt) = text_of(&part["text"]) {
                            if idx == 0 && views_text.is_none() {
                                views_text = Some(txt);
                            } else if published_text.is_none() {
                                published_text = Some(txt);
                            }
                        }
                    }
                } else if let Some(ch) = first_txt {
                    channel_name = ch;
                }
            }
        } else {
            if let Some(first_parts) = rows.first().and_then(|r| r["metadataParts"].as_array()) {
                if let Some(ch) = first_parts.first().and_then(|p| text_of(&p["text"])) {
                    channel_name = ch;
                }
            }
            for row in rows.iter().skip(1) {
                if let Some(parts) = row["metadataParts"].as_array() {
                    for (idx, part) in parts.iter().enumerate() {
                        if let Some(txt) = text_of(&part["text"]) {
                            if idx == 0 && views_text.is_none() {
                                views_text = Some(txt);
                            } else if published_text.is_none() {
                                published_text = Some(txt);
                            }
                        }
                    }
                }
            }
        }
    }
    if channel_name.is_empty() {
        channel_name = "YouTube".into();
    }

    Some(YtVideoItem {
        id: id.to_owned(),
        title,
        channel_name,
        channel_id,
        channel_avatar,
        duration_sec,
        thumbnail,
        views_text,
        published_text,
        is_live,
    })
}

pub fn parse_video_renderer(vr: &Value) -> Option<YtVideoItem> {
    let id = vr["videoId"].as_str()?.trim();
    if !valid_video_id(id) {
        return None;
    }
    let title = text_of(&vr["title"]).or_else(|| text_of(&vr["headline"]))?;
    let channel_run = vr["ownerText"]["runs"]
        .as_array()
        .and_then(|r| r.first())
        .or_else(|| vr["longBylineText"]["runs"].as_array().and_then(|r| r.first()))
        .or_else(|| vr["shortBylineText"]["runs"].as_array().and_then(|r| r.first()));

    let channel_name = channel_run
        .and_then(|r| r["text"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| text_of(&vr["ownerText"]))
        .or_else(|| text_of(&vr["shortBylineText"]))
        .unwrap_or_else(|| "YouTube".into());

    let channel_id = channel_run
        .and_then(|r| r["navigationEndpoint"]["browseEndpoint"]["browseId"].as_str())
        .filter(|s| valid_playlist_or_browse_id(s))
        .map(str::to_owned);

    let channel_avatar = vr["channelThumbnailSupportedRenderers"]["channelThumbnailWithLinkRenderer"]
        ["thumbnail"]["thumbnails"]
        .as_array()
        .and_then(|arr| best_thumb_from_array(arr))
        .or_else(|| {
            vr["channelThumbnail"]["thumbnails"]
                .as_array()
                .and_then(|arr| best_thumb_from_array(arr))
        });

    let mut duration_sec = vr["lengthSeconds"]
        .as_str()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    if duration_sec == 0 {
        if let Some(len_txt) = text_of(&vr["lengthText"]) {
            duration_sec = parse_duration_text(&len_txt);
        }
    }
    if duration_sec == 0 {
        if let Some(overlays) = vr["thumbnailOverlays"].as_array() {
            for ov in overlays {
                if let Some(txt) =
                    text_of(&ov["thumbnailOverlayTimeStatusRenderer"]["text"])
                {
                    let d = parse_duration_text(&txt);
                    if d > 0 {
                        duration_sec = d;
                        break;
                    }
                }
            }
        }
    }

    let is_live = vr["badges"]
        .as_array()
        .is_some_and(|bs| {
            bs.iter().any(|b| {
                b["metadataBadgeRenderer"]["style"].as_str() == Some("BADGE_STYLE_TYPE_LIVE_NOW")
            })
        })
        || vr["thumbnailOverlays"].as_array().is_some_and(|ovs| {
            ovs.iter().any(|o| {
                o["thumbnailOverlayTimeStatusRenderer"]["style"].as_str() == Some("LIVE")
            })
        });

    let views_text = text_of(&vr["shortViewCountText"]).or_else(|| text_of(&vr["viewCountText"]));
    let published_text = text_of(&vr["publishedTimeText"]);
    let thumbnail = best_thumbnail(&vr["thumbnail"], Some(id));

    Some(YtVideoItem {
        id: id.to_owned(),
        title,
        channel_name,
        channel_id,
        channel_avatar,
        duration_sec,
        thumbnail,
        views_text,
        published_text,
        is_live,
    })
}

pub fn parse_any_video(node: &Value) -> Option<YtVideoItem> {
    if let Some(lockup) = node.get("lockupViewModel") {
        return parse_lockup_video(lockup);
    }
    for key in [
        "videoRenderer",
        "playlistVideoRenderer",
        "playlistPanelVideoRenderer",
        "gridVideoRenderer",
        "compactVideoRenderer",
    ] {
        if let Some(vr) = node.get(key) {
            return parse_video_renderer(vr);
        }
    }
    if let Some(content) = node["richItemRenderer"].get("content") {
        return parse_any_video(content);
    }
    None
}

pub fn parse_any_playlist(node: &Value) -> Option<YtPlaylistItem> {
    if let Some(lockup) = node.get("lockupViewModel") {
        let ct = lockup["contentType"].as_str().unwrap_or("");
        if matches!(
            ct,
            "LOCKUP_CONTENT_TYPE_PLAYLIST"
                | "LOCKUP_CONTENT_TYPE_ALBUM"
                | "LOCKUP_CONTENT_TYPE_COURSE"
                | "LOCKUP_CONTENT_TYPE_PODCAST"
        ) {
            let tap_cmd = &lockup["rendererContext"]["commandContext"]["onTap"]["innertubeCommand"];
            let raw_id = lockup["contentId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| tap_cmd["watchEndpoint"]["playlistId"].as_str().map(str::trim))
                .or_else(|| tap_cmd["browseEndpoint"]["browseId"].as_str().map(str::trim))?;
            let id = raw_id.strip_prefix("VL").unwrap_or(raw_id);
            if !valid_playlist_or_browse_id(id) {
                return None;
            }
            let meta = &lockup["metadata"]["lockupMetadataViewModel"];
            let title = text_of(&meta["title"])?;
            let thumb_vm = &lockup["contentImage"]["collectionThumbnailViewModel"]
                ["primaryThumbnail"]["thumbnailViewModel"]
                .as_object()
                .map(|_| {
                    &lockup["contentImage"]["collectionThumbnailViewModel"]["primaryThumbnail"]
                        ["thumbnailViewModel"]["image"]
                })
                .unwrap_or(&lockup["contentImage"]["thumbnailViewModel"]["image"]);
            let thumbnail = {
                let u = best_thumbnail(thumb_vm, None);
                (!u.is_empty()).then_some(u)
            };
            let mut channel_name = None;
            let mut count_text = None;
            if let Some(rows) =
                meta["metadata"]["contentMetadataViewModel"]["metadataRows"].as_array()
            {
                if let Some(first) = rows
                    .first()
                    .and_then(|r| r["metadataParts"].as_array())
                    .and_then(|p| p.first())
                    .and_then(|p| text_of(&p["text"]))
                {
                    channel_name = Some(first);
                }
            }
            if let Some(overlays) = lockup["contentImage"]["collectionThumbnailViewModel"]
                ["primaryThumbnail"]["thumbnailViewModel"]["overlays"]
                .as_array()
                .or_else(|| lockup["contentImage"]["thumbnailViewModel"]["overlays"].as_array())
            {
                for ov in overlays {
                    if let Some(badges) = ov["thumbnailBottomOverlayViewModel"]["badges"]
                        .as_array()
                        .or_else(|| {
                            ov["thumbnailOverlayBadgeViewModel"]["thumbnailBadges"].as_array()
                        })
                    {
                        for b in badges {
                            if let Some(t) = b["thumbnailBadgeViewModel"]["text"]
                                .as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                count_text = Some(t.to_owned());
                            }
                        }
                    }
                }
            }
            return Some(YtPlaylistItem {
                id: id.to_owned(),
                title,
                channel_name,
                count_text,
                thumbnail,
            });
        }
    }

    for key in [
        "playlistRenderer",
        "gridPlaylistRenderer",
        "compactPlaylistRenderer",
    ] {
        if let Some(pr) = node.get(key) {
            let raw_id = pr["playlistId"].as_str()?.trim();
            let id = raw_id.strip_prefix("VL").unwrap_or(raw_id);
            if !valid_playlist_or_browse_id(id) {
                return None;
            }
            let title = text_of(&pr["title"])?;
            let channel_name = text_of(&pr["shortBylineText"]).or_else(|| text_of(&pr["longBylineText"]));
            let count_text = text_of(&pr["videoCountText"])
                .or_else(|| text_of(&pr["videoCountShortText"]))
                .or_else(|| pr["videoCount"].as_str().map(|c| format!("{c} видео")));
            let thumb = pr["thumbnails"]
                .as_array()
                .and_then(|a| a.first())
                .map(|t| best_thumbnail(t, None))
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    let s = best_thumbnail(&pr["thumbnail"], None);
                    (!s.is_empty()).then_some(s)
                });
            return Some(YtPlaylistItem {
                id: id.to_owned(),
                title,
                channel_name,
                count_text,
                thumbnail: thumb,
            });
        }
    }

    if let Some(content) = node["richItemRenderer"].get("content") {
        return parse_any_playlist(content);
    }
    None
}

pub fn parse_channel_renderer(node: &Value) -> Option<YtChannelItem> {
    let cr = node.get("channelRenderer")?;
    let id = cr["channelId"].as_str()?.trim();
    if !valid_playlist_or_browse_id(id) {
        return None;
    }
    let name = text_of(&cr["title"])?;
    let subscribers_text = text_of(&cr["videoCountText"]).or_else(|| text_of(&cr["subscriberCountText"]));
    let handle = cr["navigationEndpoint"]["browseEndpoint"]["canonicalBaseUrl"]
        .as_str()
        .map(|s| s.trim().trim_start_matches('/'))
        .filter(|s| s.starts_with('@'))
        .map(str::to_owned);
    let avatar = {
        let u = best_thumbnail(&cr["thumbnail"], None);
        (!u.is_empty()).then_some(u)
    };
    Some(YtChannelItem {
        id: id.to_owned(),
        name,
        handle,
        subscribers_text,
        avatar,
    })
}

pub fn collect_videos_and_playlists(
    root: &Value,
    videos: &mut Vec<YtVideoItem>,
    playlists: &mut Vec<YtPlaylistItem>,
    seen_videos: &mut HashSet<String>,
    seen_playlists: &mut HashSet<String>,
) {
    match root {
        Value::Object(map) => {
            if let Some(v) = parse_any_video(root) {
                if seen_videos.insert(v.id.clone()) {
                    videos.push(v);
                }
                return;
            }
            if let Some(p) = parse_any_playlist(root) {
                if seen_playlists.insert(p.id.clone()) {
                    playlists.push(p);
                }
                return;
            }
            for val in map.values() {
                collect_videos_and_playlists(val, videos, playlists, seen_videos, seen_playlists);
            }
        }
        Value::Array(arr) => {
            for item in arr {
                collect_videos_and_playlists(item, videos, playlists, seen_videos, seen_playlists);
            }
        }
        _ => {}
    }
}

fn is_recommended_playlist_section(node: &Value) -> bool {
    if let Some(tid) = node["targetId"].as_str() {
        let low = tid.to_ascii_lowercase();
        if low.contains("recommend") || low.contains("suggest") || low.contains("related") {
            return true;
        }
    }
    if node.get("shelfRenderer").is_some()
        || node.get("richShelfRenderer").is_some()
        || node.get("horizontalCardListRenderer").is_some()
        || node.get("reelShelfRenderer").is_some()
    {
        return true;
    }
    if let Some(contents) = node["contents"].as_array() {
        if !contents.is_empty()
            && contents.iter().all(|c| {
                c.get("shelfRenderer").is_some()
                    || c.get("richShelfRenderer").is_some()
                    || c.get("horizontalCardListRenderer").is_some()
                    || c.get("itemSectionHeaderRenderer").is_some()
                    || c.get("playlistAddToOptionRenderer").is_some()
            })
        {
            return true;
        }
    }
    false
}

fn collect_playlist_items_strict(
    items: &[Value],
    videos: &mut Vec<YtVideoItem>,
    seen: &mut HashSet<String>,
    continuation: &mut Option<String>,
) {
    for item in items {
        if let Some(v) = parse_any_video(item) {
            if seen.insert(v.id.clone()) {
                videos.push(v);
            }
            continue;
        }
        if item.get("continuationItemRenderer").is_some() && continuation.is_none() {
            *continuation = extract_continuation_token(item);
        }
    }
}

/// Strictly parses ONLY the real tracks (and pagination token) of a YouTube playlist (`VL...`, `VLLL`, `VLWL`),
/// excluding YouTube's "Рекомендуемые видео" (`Recommended videos`) shelves, sidebars, and headers that
/// YouTube appends below a signed-in user's own playlists.
pub fn parse_playlist_browse(root: &Value) -> (Vec<YtVideoItem>, Option<String>) {
    let mut videos = Vec::new();
    let mut seen = HashSet::new();
    let mut continuation = None;

    // 1. Continuation responses (`appendContinuationItemsAction` / `playlistVideoListContinuation`)
    if let Some(cont_items) = root["continuationContents"]["playlistVideoListContinuation"]
        ["contents"]
        .as_array()
    {
        collect_playlist_items_strict(cont_items, &mut videos, &mut seen, &mut continuation);
        if continuation.is_none() {
            if let Some(conts) = root["continuationContents"]["playlistVideoListContinuation"]
                ["continuations"]
                .as_array()
            {
                for c in conts {
                    if let Some(tok) = c["nextContinuationData"]["continuation"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        continuation = Some(tok.to_owned());
                        break;
                    }
                }
            }
        }
        return (videos, continuation);
    }

    for action_key in ["onResponseReceivedActions", "onResponseReceivedCommands"] {
        if let Some(actions) = root[action_key].as_array() {
            let mut matched_action = false;
            for act in actions {
                let append = act
                    .get("appendContinuationItemsAction")
                    .or_else(|| act.get("reloadContinuationItemsCommand"));
                let Some(cmd) = append else { continue };
                if let Some(tid) = cmd["targetId"].as_str() {
                    let low = tid.to_ascii_lowercase();
                    if low.contains("recommend") || low.contains("suggest") || low.contains("related") {
                        continue;
                    }
                }
                if let Some(items) = cmd["continuationItems"].as_array() {
                    matched_action = true;
                    collect_playlist_items_strict(items, &mut videos, &mut seen, &mut continuation);
                }
            }
            if matched_action {
                return (videos, continuation);
            }
        }
    }

    // 2. Initial browse page: inspect ONLY the selected tab's primary sectionListRenderer
    let tabs = root["contents"]["twoColumnBrowseResultsRenderer"]["tabs"].as_array();
    let selected_tab = tabs.and_then(|arr| {
        arr.iter()
            .find(|t| t["tabRenderer"]["selected"].as_bool() == Some(true))
            .or_else(|| arr.first())
    });

    if let Some(secs) = selected_tab
        .and_then(|t| t["tabRenderer"]["content"]["sectionListRenderer"]["contents"].as_array())
    {
        // Priority A: explicit `playlistVideoListRenderer` (standard & user-owned playlists, Liked, Watch Later)
        for sec in secs {
            if let Some(isr_contents) = sec["itemSectionRenderer"]["contents"].as_array() {
                for entry in isr_contents {
                    if let Some(pvlr) = entry.get("playlistVideoListRenderer") {
                        if let Some(items) = pvlr["contents"].as_array() {
                            collect_playlist_items_strict(
                                items,
                                &mut videos,
                                &mut seen,
                                &mut continuation,
                            );
                        }
                        if continuation.is_none() {
                            if let Some(conts) = pvlr["continuations"].as_array() {
                                for c in conts {
                                    if let Some(tok) = c["nextContinuationData"]["continuation"]
                                        .as_str()
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                    {
                                        continuation = Some(tok.to_owned());
                                        break;
                                    }
                                }
                            }
                        }
                        return (videos, continuation);
                    }
                }
            }
        }

        // Priority B: modern 2026 playlist layout putting `lockupViewModel` directly in the first `itemSectionRenderer`
        for sec in secs {
            let Some(isr) = sec.get("itemSectionRenderer") else {
                continue;
            };
            if is_recommended_playlist_section(isr) {
                continue;
            }
            if let Some(items) = isr["contents"].as_array() {
                collect_playlist_items_strict(items, &mut videos, &mut seen, &mut continuation);
                if !videos.is_empty() {
                    return (videos, continuation);
                }
            }
        }
    }

    // Priority C: album / music shelf inside `singleColumnBrowseResultsRenderer` or `richGridRenderer`
    if let Some(grid_items) = selected_tab
        .and_then(|t| t["tabRenderer"]["content"]["richGridRenderer"]["contents"].as_array())
    {
        collect_playlist_items_strict(grid_items, &mut videos, &mut seen, &mut continuation);
    }

    (videos, continuation)
}

pub fn extract_continuation_token(root: &Value) -> Option<String> {
    fn walk(node: &Value, out: &mut Option<String>) {
        match node {
            Value::Object(map) => {
                if let Some(cir) = map.get("continuationItemRenderer") {
                    if let Some(tok) = cir["continuationEndpoint"]["continuationCommand"]["token"]
                        .as_str()
                        .or_else(|| {
                            cir["continuationEndpoint"]["commandExecutorCommand"]["commands"]
                                .as_array()
                                .and_then(|cmds| {
                                    cmds.iter().find_map(|c| {
                                        c["continuationCommand"]["token"].as_str()
                                    })
                                })
                        })
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        *out = Some(tok.to_owned());
                    }
                    return;
                }
                if let Some(tok) = map
                    .get("nextContinuationData")
                    .and_then(|d| d["continuation"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    *out = Some(tok.to_owned());
                    return;
                }
                for (k, val) in map {
                    // Never confuse header/engagement-panel or filter-chip tokens with bottom-of-list pagination tokens
                    if matches!(
                        k.as_str(),
                        "header"
                            | "topbar"
                            | "metadata"
                            | "microformat"
                            | "showEngagementPanelEndpoint"
                            | "engagementPanel"
                            | "engagementPanels"
                            | "feedFilterChipBarRenderer"
                            | "chipCloudChipRenderer"
                            | "chipBarViewModel"
                            | "chipViewModel"
                            | "commandContext"
                    ) {
                        continue;
                    }
                    walk(val, out);
                }
            }
            Value::Array(arr) => {
                for item in arr {
                    walk(item, out);
                }
            }
            _ => {}
        }
    }
    let mut found = None;
    for primary in [
        "contents",
        "onResponseReceivedActions",
        "onResponseReceivedCommands",
        "continuationContents",
    ] {
        if let Some(branch) = root.get(primary) {
            walk(branch, &mut found);
            if found.is_some() {
                return found;
            }
        }
    }
    walk(root, &mut found);
    found
}

fn push_chip_entry(chips: &mut Vec<YtChip>, idx: usize, label: String, selected: bool, cont: Option<String>) {
    let id = if label.eq_ignore_ascii_case("Музыка") || label.eq_ignore_ascii_case("Music") {
        "music".into()
    } else if label.eq_ignore_ascii_case("Все") || label.eq_ignore_ascii_case("All") {
        "all".into()
    } else {
        format!("chip-{idx}-{label}")
    };
    chips.push(YtChip {
        id,
        label: label.clone(),
        selected,
        continuation: cont,
        query_fallback: Some(label),
    });
}

fn token_from_command(cmd: &Value) -> Option<String> {
    cmd["continuationCommand"]["token"]
        .as_str()
        .or_else(|| {
            cmd["commandExecutorCommand"]["commands"]
                .as_array()
                .and_then(|cmds| {
                    cmds.iter()
                        .find_map(|c| c["continuationCommand"]["token"].as_str())
                })
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

pub fn parse_filter_chips(root: &Value) -> Vec<YtChip> {
    // 1. Modern `chipBarViewModel.chips[].chipViewModel` (used on YouTube channel Videos tabs & reloads)
    let modern_chips = root["contents"]["twoColumnBrowseResultsRenderer"]["tabs"]
        .as_array()
        .and_then(|tabs| {
            tabs.iter().find_map(|t| {
                t["tabRenderer"]["content"]["richGridRenderer"]["header"]["chipBarViewModel"]
                    ["chips"]
                    .as_array()
            })
        })
        .or_else(|| {
            root["onResponseReceivedActions"]
                .as_array()
                .and_then(|acts| {
                    acts.iter().find_map(|a| {
                        a["reloadContinuationItemsCommand"]["continuationItems"]
                            .as_array()
                            .and_then(|ci| {
                                ci.iter()
                                    .find_map(|x| x["chipBarViewModel"]["chips"].as_array())
                            })
                    })
                })
        });

    let mut chips = Vec::new();
    if let Some(raw_chips) = modern_chips {
        for (idx, c) in raw_chips.iter().enumerate() {
            let vm = &c["chipViewModel"];
            let Some(label) = vm["text"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| text_of(&vm["text"]))
            else {
                continue;
            };
            let selected = vm["selected"].as_bool().unwrap_or(false);
            let cont = token_from_command(&vm["tapCommand"]["innertubeCommand"])
                .or_else(|| token_from_command(&vm["tapCommand"]));
            push_chip_entry(&mut chips, idx, label, selected, cont);
        }
        if !chips.is_empty() {
            return chips;
        }
    }

    // 2. Classic `feedFilterChipBarRenderer.contents[].chipCloudChipRenderer` (Home feed & older browse pages)
    let classic_chips = root["contents"]["twoColumnBrowseResultsRenderer"]["tabs"]
        .as_array()
        .and_then(|tabs| {
            tabs.iter().find_map(|t| {
                t["tabRenderer"]["content"]["richGridRenderer"]["header"]["feedFilterChipBarRenderer"]
                    ["contents"]
                    .as_array()
            })
        })
        .or_else(|| {
            root["onResponseReceivedActions"]
                .as_array()
                .and_then(|acts| {
                    acts.iter().find_map(|a| {
                        a["reloadContinuationItemsCommand"]["continuationItems"]
                            .as_array()
                            .and_then(|ci| {
                                ci.iter().find_map(|x| {
                                    x["feedFilterChipBarRenderer"]["contents"].as_array()
                                })
                            })
                    })
                })
        });

    if let Some(raw_chips) = classic_chips {
        for (idx, c) in raw_chips.iter().enumerate() {
            let cr = &c["chipCloudChipRenderer"];
            let Some(label) = text_of(&cr["text"]) else {
                continue;
            };
            let selected = cr["isSelected"].as_bool().unwrap_or(false);
            let cont = token_from_command(&cr["navigationEndpoint"]);
            push_chip_entry(&mut chips, idx, label, selected, cont);
        }
    }
    chips
}

pub fn parse_section_header(root: &Value) -> SectionHeaderInfo {
    let phr = &root["header"]["pageHeaderRenderer"];
    let phvm = &phr["content"]["pageHeaderViewModel"];

    let title = text_of(&phr["pageTitle"])
        .or_else(|| text_of(&phvm["title"]["dynamicTextViewModel"]["text"]))
        .or_else(|| text_of(&root["header"]["playlistHeaderRenderer"]["title"]))
        .or_else(|| text_of(&root["header"]["c4TabbedHeaderRenderer"]["title"]))
        .or_else(|| text_of(&root["metadata"]["channelMetadataRenderer"]["title"]));

    let mut meta_parts = Vec::new();
    if let Some(rows) = phvm["metadata"]["contentMetadataViewModel"]["metadataRows"].as_array() {
        for row in rows {
            if let Some(parts) = row["metadataParts"].as_array() {
                for p in parts {
                    if let Some(t) = text_of(&p["text"]) {
                        if !meta_parts.contains(&t) {
                            meta_parts.push(t);
                        }
                    }
                }
            }
        }
    }

    let subtitle = if !meta_parts.is_empty() {
        Some(meta_parts.join(" · "))
    } else {
        text_of(&root["header"]["playlistHeaderRenderer"]["numVideosText"]).or_else(|| {
            let handle = text_of(&root["header"]["c4TabbedHeaderRenderer"]["channelHandleText"]);
            let subs = text_of(&root["header"]["c4TabbedHeaderRenderer"]["subscriberCountText"]);
            let vids = text_of(&root["header"]["c4TabbedHeaderRenderer"]["videosCountText"]);
            let joined: Vec<String> = [handle, subs, vids].into_iter().flatten().collect();
            (!joined.is_empty()).then(|| joined.join(" · "))
        })
    };

    let avatar = {
        let vm_av = best_thumbnail(
            &phvm["image"]["decoratedAvatarViewModel"]["avatar"]["avatarViewModel"]["image"],
            None,
        );
        let hero_av = best_thumbnail(
            &phvm["heroImage"]["contentPreviewImageViewModel"]["image"],
            None,
        );
        if !vm_av.is_empty() {
            Some(vm_av)
        } else if !hero_av.is_empty() {
            Some(hero_av)
        } else {
            let c4 = best_thumbnail(&root["header"]["c4TabbedHeaderRenderer"]["avatar"], None);
            if !c4.is_empty() {
                Some(c4)
            } else {
                let meta_av = best_thumbnail(
                    &root["metadata"]["channelMetadataRenderer"]["avatar"],
                    None,
                );
                (!meta_av.is_empty()).then_some(meta_av)
            }
        }
    };

    let banner = {
        let vm_b = best_thumbnail(&phvm["banner"]["imageBannerViewModel"]["image"], None);
        if !vm_b.is_empty() {
            Some(vm_b)
        } else {
            let c4_b = best_thumbnail(&root["header"]["c4TabbedHeaderRenderer"]["banner"], None);
            (!c4_b.is_empty()).then_some(c4_b)
        }
    };

    let subscribed = extract_header_subscribed(&root["header"]).or_else(|| {
        root["frameworkUpdates"]["entityBatchUpdate"]["mutations"]
            .as_array()
            .and_then(|muts| {
                muts.iter().find_map(|m| {
                    m["payload"]["subscriptionStateEntity"]["subscribed"].as_bool()
                })
            })
    });

    SectionHeaderInfo {
        title,
        subtitle,
        avatar,
        banner,
        subscribed,
    }
}

fn extract_header_subscribed(node: &Value) -> Option<bool> {
    match node {
        Value::Object(map) => {
            if let Some(b) = map
                .get("subscribeButtonRenderer")
                .and_then(|sbr| sbr.get("subscribed"))
                .and_then(Value::as_bool)
            {
                return Some(b);
            }
            if let Some(sbvm) = map.get("subscribeButtonViewModel") {
                if let Some(b) = sbvm
                    .pointer("/subscribeButtonContent/subscribeState/subscribed")
                    .or_else(|| sbvm.pointer("/subscribeButtonContent/subscribed"))
                    .or_else(|| sbvm.pointer("/state/subscribed"))
                    .or_else(|| sbvm.get("subscribed"))
                    .and_then(Value::as_bool)
                {
                    return Some(b);
                }
            }
            map.values().find_map(extract_header_subscribed)
        }
        Value::Array(arr) => arr.iter().find_map(extract_header_subscribed),
        _ => None,
    }
}

pub fn parse_home_browse(root: &Value, signed_in: bool) -> (Vec<YtChip>, Vec<YtShelf>, Vec<YtVideoItem>, Option<String>) {
    let chips = parse_filter_chips(root);
    let mut shelves = Vec::new();
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    let mut continuation = None;

    let rich_grid = root["contents"]["twoColumnBrowseResultsRenderer"]["tabs"]
        .as_array()
        .and_then(|tabs| {
            tabs.iter().find_map(|t| t["tabRenderer"]["content"].get("richGridRenderer"))
        })
        .or_else(|| {
            root["onResponseReceivedActions"]
                .as_array()
                .and_then(|acts| {
                    acts.iter().find_map(|a| {
                        a["reloadContinuationItemsCommand"].get("continuationItems")
                            .or_else(|| a["appendContinuationItemsAction"].get("continuationItems"))
                    })
                })
        });

    let entries = rich_grid
        .and_then(|rg| rg["contents"].as_array().or_else(|| rg.as_array()));

    if let Some(list) = entries {
        for entry in list {
            if let Some(tok) = entry["continuationItemRenderer"]["continuationEndpoint"]
                ["continuationCommand"]["token"]
                .as_str()
            {
                continuation = Some(tok.to_owned());
                continue;
            }
            if let Some(sec) = entry.get("richSectionRenderer") {
                let shelf = &sec["content"]["richShelfRenderer"];
                let title = text_of(&shelf["title"]).unwrap_or_default();
                if !title.is_empty() {
                    let mut shelf_items = Vec::new();
                    if let Some(s_contents) = shelf["contents"].as_array() {
                        for sc in s_contents {
                            if let Some(v) = parse_any_video(sc) {
                                if seen.insert(v.id.clone()) {
                                    shelf_items.push(v);
                                }
                            }
                        }
                    }
                    if !shelf_items.is_empty() {
                        shelves.push(YtShelf {
                            title,
                            items: shelf_items,
                        });
                    }
                }
                continue;
            }
            if let Some(v) = parse_any_video(entry) {
                if seen.insert(v.id.clone()) {
                    items.push(v);
                }
            }
        }
    }

    if continuation.is_none() {
        continuation = extract_continuation_token(root);
    }

    let _ = signed_in;
    (chips, shelves, items, continuation)
}

pub fn parse_search_response(root: &Value) -> YtSearchResults {
    let mut videos = Vec::new();
    let mut playlists = Vec::new();
    let mut channels = Vec::new();
    let mut seen_v = HashSet::new();
    let mut seen_p = HashSet::new();
    let mut seen_c = HashSet::new();

    let parse_section_items = |items: &[Value],
                               videos: &mut Vec<YtVideoItem>,
                               playlists: &mut Vec<YtPlaylistItem>,
                               channels: &mut Vec<YtChannelItem>,
                               seen_v: &mut HashSet<String>,
                               seen_p: &mut HashSet<String>,
                               seen_c: &mut HashSet<String>| {
        for item in items {
            if let Some(ch) = parse_channel_renderer(item) {
                if seen_c.insert(ch.id.clone()) {
                    channels.push(ch);
                }
                continue;
            }
            if let Some(v) = parse_any_video(item) {
                if seen_v.insert(v.id.clone()) {
                    videos.push(v);
                }
                continue;
            }
            if let Some(p) = parse_any_playlist(item) {
                if seen_p.insert(p.id.clone()) {
                    playlists.push(p);
                }
                continue;
            }
            if let Some(shelf_items) = item["gridShelfViewModel"]["contents"].as_array() {
                for s_item in shelf_items {
                    if let Some(v) = parse_any_video(s_item) {
                        if seen_v.insert(v.id.clone()) {
                            videos.push(v);
                        }
                    }
                }
            }
        }
    };

    if let Some(secs) = root["contents"]["twoColumnSearchResultsRenderer"]["primaryContents"]
        ["sectionListRenderer"]["contents"]
        .as_array()
    {
        for sec in secs {
            if let Some(contents) = sec["itemSectionRenderer"]["contents"].as_array() {
                parse_section_items(
                    contents,
                    &mut videos,
                    &mut playlists,
                    &mut channels,
                    &mut seen_v,
                    &mut seen_p,
                    &mut seen_c,
                );
            }
        }
    }

    if let Some(cmds) = root["onResponseReceivedCommands"].as_array() {
        for cmd in cmds {
            if let Some(cont_items) =
                cmd["appendContinuationItemsAction"]["continuationItems"].as_array()
            {
                for entry in cont_items {
                    if let Some(contents) = entry["itemSectionRenderer"]["contents"].as_array() {
                        parse_section_items(
                            contents,
                            &mut videos,
                            &mut playlists,
                            &mut channels,
                            &mut seen_v,
                            &mut seen_p,
                            &mut seen_c,
                        );
                    }
                }
            }
        }
    }

    YtSearchResults {
        videos,
        playlists,
        channels,
        continuation: extract_continuation_token(root),
    }
}

pub fn parse_next_response(root: &Value) -> (Vec<YtVideoItem>, Vec<YtChapter>) {
    let mut related = Vec::new();
    let mut seen = HashSet::new();
    if let Some(results) = root["contents"]["twoColumnWatchNextResults"]["secondaryResults"]
        ["secondaryResults"]["results"]
        .as_array()
    {
        for item in results {
            if let Some(v) = parse_any_video(item) {
                if seen.insert(v.id.clone()) {
                    related.push(v);
                }
            }
        }
    }

    let mut chapters = Vec::new();
    if let Some(markers_map) = root["playerOverlays"]["playerOverlayRenderer"]
        ["decoratedPlayerBarRenderer"]["decoratedPlayerBarRenderer"]["playerBar"]
        ["multiMarkersPlayerBarRenderer"]["markersMap"]
        .as_array()
    {
        // Prefer explicit DESCRIPTION_CHAPTERS over AUTO_CHAPTERS when both exist
        let chosen = markers_map
            .iter()
            .find(|m| m["key"].as_str() == Some("DESCRIPTION_CHAPTERS"))
            .or_else(|| {
                markers_map
                    .iter()
                    .find(|m| m["key"].as_str() == Some("AUTO_CHAPTERS"))
            })
            .or_else(|| markers_map.first());

        if let Some(raw_chaps) = chosen.and_then(|m| m["value"]["chapters"].as_array()) {
            for ch in raw_chaps {
                let cr = &ch["chapterRenderer"];
                let Some(title) = text_of(&cr["title"]) else {
                    continue;
                };
                let ms = cr["timeRangeStartMillis"].as_u64().unwrap_or(0);
                let thumb = {
                    let u = best_thumbnail(&cr["thumbnail"], None);
                    (!u.is_empty()).then_some(u)
                };
                chapters.push(YtChapter {
                    title,
                    start_sec: (ms / 1000) as u32,
                    thumbnail: thumb,
                });
            }
        }
    }
    (related, chapters)
}

/// Parses `/youtubei/v1/next` playlist panel responses used by YouTube Mixes / Radio (`RD...`, `RDEM...`, `RDQM...`).
pub fn parse_mix_playlist_next(
    root: &Value,
) -> (Option<String>, Option<String>, Vec<YtVideoItem>, Option<String>) {
    let pl = root["contents"]["twoColumnWatchNextResults"]["playlist"]
        .get("playlist")
        .or_else(|| root["continuationContents"].get("playlistPanelContinuation"));

    let mut title = None;
    let mut subtitle = None;
    let mut videos = Vec::new();
    let mut seen = HashSet::new();
    let mut continuation = None;

    if let Some(panel) = pl {
        title = text_of(&panel["title"]);
        subtitle = text_of(&panel["ownerName"]).or_else(|| text_of(&panel["totalVideosText"]));
        if let Some(contents) = panel["contents"].as_array() {
            for item in contents {
                if let Some(v) = parse_any_video(item) {
                    if seen.insert(v.id.clone()) {
                        videos.push(v);
                    }
                } else if continuation.is_none() {
                    continuation = extract_continuation_token(item);
                }
            }
        }
        if continuation.is_none() {
            if let Some(conts) = panel["continuations"].as_array() {
                for c in conts {
                    if let Some(tok) = c["nextContinuationData"]["continuation"]
                        .as_str()
                        .or_else(|| c["nextRadioContinuationData"]["continuation"].as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        continuation = Some(tok.to_owned());
                        break;
                    }
                }
            }
        }
    }

    (title, subtitle, videos, continuation)
}

pub fn parse_caption_tracks(player_json: &Value) -> Vec<YtCaptionTrack> {
    let mut out = Vec::new();
    let Some(list) = player_json["captions"]["playerCaptionsTracklistRenderer"]["captionTracks"]
        .as_array()
    else {
        return out;
    };
    for item in list {
        let Some(base_url) = item["baseUrl"].as_str().and_then(clean_https_img) else {
            continue;
        };
        let lang = item["languageCode"]
            .as_str()
            .unwrap_or("und")
            .trim()
            .to_owned();
        let name = text_of(&item["name"]).unwrap_or_else(|| lang.clone());
        let is_auto = item["kind"].as_str() == Some("asr");
        out.push(YtCaptionTrack {
            language_code: lang,
            name,
            base_url,
            is_auto,
        });
    }
    // Prefer Russian and human-authored tracks first, then English, then others
    out.sort_by_key(|t| {
        let lang_rank = if t.language_code.starts_with("ru") {
            0
        } else if t.language_code.starts_with("en") {
            1
        } else {
            2
        };
        (if t.is_auto { 1 } else { 0 }, lang_rank)
    });
    out
}

pub fn parse_json3_captions(raw: &str) -> Vec<YtCaptionLine> {
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let Some(events) = v["events"].as_array() else {
        return Vec::new();
    };
    let mut lines = Vec::new();
    for ev in events {
        let Some(segs) = ev["segs"].as_array() else {
            continue;
        };
        let start_ms = ev["tStartMs"].as_u64().unwrap_or(0);
        let dur_ms = ev["dDurationMs"].as_u64().unwrap_or(2500);
        let end_ms = start_ms.saturating_add(dur_ms.max(400));

        let mut raw_words: Vec<(Option<u64>, String)> = Vec::new();
        let mut full = String::new();
        let mut has_explicit_offsets = false;
        for (idx, seg) in segs.iter().enumerate() {
            let Some(utf8) = seg["utf8"].as_str() else {
                continue;
            };
            full.push_str(utf8);
            let cleaned = utf8.replace('\n', " ").trim().to_owned();
            if cleaned.is_empty() {
                continue;
            }
            let offset_opt = seg["tOffsetMs"].as_u64();
            if idx > 0 && offset_opt.is_some() {
                has_explicit_offsets = true;
            }
            raw_words.push((offset_opt, cleaned));
        }
        let mut words = Vec::new();
        if has_explicit_offsets && raw_words.len() > 1 {
            let mut last_offset = 0u64;
            for (idx, (offset_opt, text)) in raw_words.iter().enumerate() {
                let offset = offset_opt.unwrap_or(last_offset).max(last_offset);
                last_offset = offset;
                let w_start = start_ms.saturating_add(offset);
                let next_offset = raw_words
                    .get(idx + 1)
                    .and_then(|(n_off, _)| *n_off)
                    .unwrap_or(dur_ms);
                let w_end = start_ms
                    .saturating_add(next_offset.max(offset + 120))
                    .min(end_ms);
                words.push(YtCaptionWord {
                    start_ms: w_start,
                    end_ms: w_end,
                    text: text.clone(),
                });
            }
        }
        let clean_line = full
            .replace('\n', " ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let lower_line = clean_line.to_lowercase();
        let music_only = clean_line.is_empty()
            || matches!(
                lower_line.as_str(),
                "[музыка]" | "[music]" | "(музыка)" | "(music)" | "[аплодисменты]" | "[applause]"
            )
            || clean_line
                .chars()
                .all(|c| c.is_whitespace() || matches!(c, '♪' | '♫' | '♬' | '♩'));
        if music_only {
            continue;
        }
        lines.push(YtCaptionLine {
            start_ms,
            end_ms,
            text: clean_line,
            words,
        });
    }
    lines
}

pub fn find_uc_browse_id(node: &Value) -> Option<String> {
    match node {
        Value::Object(map) => {
            if let Some(id) = map
                .get("browseEndpoint")
                .and_then(|be| be["browseId"].as_str())
                .map(str::trim)
                .filter(|id| id.starts_with("UC") && valid_playlist_or_browse_id(id))
            {
                return Some(id.to_owned());
            }
            for val in map.values() {
                if let Some(found) = find_uc_browse_id(val) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(arr) => arr.iter().find_map(find_uc_browse_id),
        _ => None,
    }
}

pub fn is_explicitly_logged_out(root: &Value) -> bool {
    root["responseContext"]["mainAppWebResponseContext"]["loggedOut"].as_bool() == Some(true)
}

pub fn parse_account_menu(root: &Value) -> Option<YtUser> {
    let actions = root["actions"].as_array()?;
    for act in actions {
        let menu = &act["openPopupAction"]["popup"]["multiPageMenuRenderer"];
        let header = menu["header"]
            .get("activeAccountHeaderRenderer")
            .or_else(|| menu["header"].get("googleAccountHeaderRenderer"));
        if let Some(hdr) = header {
            if let Some(name) = text_of(&hdr["accountName"]).or_else(|| text_of(&hdr["name"])) {
                let handle = text_of(&hdr["channelHandle"]).or_else(|| text_of(&hdr["email"]));
                let avatar = {
                    let u = best_thumbnail(&hdr["accountPhoto"], None);
                    (!u.is_empty()).then_some(u)
                };
                // Modern YouTube places "Посмотреть канал" (`UC...`) inside `activeAccountHeaderRenderer.manageAccountTitle`,
                // while classic layouts placed it in `sections[].multiPageMenuSectionRenderer.items`.
                let channel_id =
                    find_uc_browse_id(hdr).or_else(|| find_uc_browse_id(&menu["sections"]));
                return Some(YtUser {
                    channel_id,
                    name,
                    handle,
                    avatar,
                });
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_durations_and_validates_video_ids() {
        assert_eq!(parse_duration_text("3:42"), 222);
        assert_eq!(parse_duration_text("2:43:18"), 9798);
        assert_eq!(parse_duration_text("0:09"), 9);
        assert_eq!(parse_duration_text("LIVE"), 0);
        assert!(valid_video_id("dQw4w9WgXcQ"));
        assert!(!valid_video_id("short"));
        assert!(!valid_video_id("bad/slash12"));
    }

    #[test]
    fn parses_modern_lockup_view_model_video() {
        let sample = json!({
            "lockupViewModel": {
                "contentId": "dQw4w9WgXcQ",
                "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
                "contentImage": {
                    "thumbnailViewModel": {
                        "image": {
                            "sources": [
                                { "url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg", "width": 336, "height": 188 }
                            ]
                        },
                        "overlays": [
                            {
                                "thumbnailBottomOverlayViewModel": {
                                    "badges": [
                                        { "thumbnailBadgeViewModel": { "text": "3:33" } }
                                    ]
                                }
                            }
                        ]
                    }
                },
                "metadata": {
                    "lockupMetadataViewModel": {
                        "title": { "content": "Rick Astley - Never Gonna Give You Up (Official Video)" },
                        "image": {
                            "decoratedAvatarViewModel": {
                                "avatar": {
                                    "avatarViewModel": {
                                        "image": { "sources": [{ "url": "https://yt3.ggpht.com/avatar=s68" }] }
                                    }
                                },
                                "rendererContext": {
                                    "commandContext": {
                                        "onTap": {
                                            "innertubeCommand": {
                                                "browseEndpoint": { "browseId": "UCuAXFkgsw1L7xaCfnd5JJOw" }
                                            }
                                        }
                                    }
                                }
                            }
                        },
                        "metadata": {
                            "contentMetadataViewModel": {
                                "metadataRows": [
                                    { "metadataParts": [{ "text": { "content": "Rick Astley" } }] },
                                    {
                                        "metadataParts": [
                                            { "text": { "content": "1,6 млрд просмотров" } },
                                            { "text": { "content": "15 лет назад" } }
                                        ]
                                    }
                                ]
                            }
                        }
                    }
                }
            }
        });

        let parsed = parse_any_video(&sample).expect("parsed lockup video");
        assert_eq!(parsed.id, "dQw4w9WgXcQ");
        assert_eq!(
            parsed.title,
            "Rick Astley - Never Gonna Give You Up (Official Video)"
        );
        assert_eq!(parsed.channel_name, "Rick Astley");
        assert_eq!(
            parsed.channel_id.as_deref(),
            Some("UCuAXFkgsw1L7xaCfnd5JJOw")
        );
        assert_eq!(parsed.duration_sec, 213);
        assert_eq!(parsed.views_text.as_deref(), Some("1,6 млрд просмотров"));
        assert_eq!(parsed.published_text.as_deref(), Some("15 лет назад"));
    }

    #[test]
    fn parses_json3_captions_with_word_timings_and_chapters() {
        let json3 = r#"{
            "events": [
                {
                    "tStartMs": 1000,
                    "dDurationMs": 2000,
                    "segs": [
                        { "utf8": "We're ", "tOffsetMs": 0 },
                        { "utf8": "no ", "tOffsetMs": 500 },
                        { "utf8": "strangers", "tOffsetMs": 900 }
                    ]
                }
            ]
        }"#;
        let lines = parse_json3_captions(json3);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "We're no strangers");
        assert_eq!(lines[0].start_ms, 1000);
        assert_eq!(lines[0].end_ms, 3000);
        assert_eq!(lines[0].words.len(), 3);
        assert_eq!(lines[0].words[1].start_ms, 1500);

        let next_json = json!({
            "playerOverlays": {
                "playerOverlayRenderer": {
                    "decoratedPlayerBarRenderer": {
                        "decoratedPlayerBarRenderer": {
                            "playerBar": {
                                "multiMarkersPlayerBarRenderer": {
                                    "markersMap": [
                                        {
                                            "key": "DESCRIPTION_CHAPTERS",
                                            "value": {
                                                "chapters": [
                                                    { "chapterRenderer": { "title": { "simpleText": "Вступление" }, "timeRangeStartMillis": 0 } },
                                                    { "chapterRenderer": { "title": { "simpleText": "Припев" }, "timeRangeStartMillis": 43000 } }
                                                ]
                                            }
                                        }
                                    ]
                                }
                            }
                        }
                    }
                }
            }
        });
        let (_, chaps) = parse_next_response(&next_json);
        assert_eq!(chaps.len(), 2);
        assert_eq!(chaps[0].title, "Вступление");
        assert_eq!(chaps[1].start_sec, 43);
    }

    #[test]
    fn channel_lockup_video_preserves_views_and_upload_date_when_channel_row_omitted() {
        let sample = json!({
            "lockupViewModel": {
                "contentId": "dQw4w9WgXcQ",
                "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
                "contentImage": {
                    "thumbnailViewModel": {
                        "image": {
                            "sources": [{ "url": "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" }]
                        },
                        "overlays": [{
                            "thumbnailBottomOverlayViewModel": {
                                "badges": [{ "thumbnailBadgeViewModel": { "text": "20:02" } }]
                            }
                        }]
                    }
                },
                "metadata": {
                    "lockupMetadataViewModel": {
                        "title": { "content": "Мудрое Дерево Взорвалось - STALKER #5" },
                        "metadata": {
                            "contentMetadataViewModel": {
                                "metadataRows": [
                                    {
                                        "metadataParts": [
                                            { "text": { "content": "26 тыс. просмотров" } },
                                            { "text": { "content": "5 дней назад" } }
                                        ]
                                    }
                                ]
                            }
                        }
                    }
                }
            }
        });

        let parsed = parse_any_video(&sample).expect("parsed channel lockup video");
        assert_eq!(parsed.views_text.as_deref(), Some("26 тыс. просмотров"));
        assert_eq!(parsed.published_text.as_deref(), Some("5 дней назад"));
        assert_ne!(parsed.channel_name, "26 тыс. просмотров");
    }

    #[test]
    fn extracts_modern_channel_header_and_continuation_tokens() {
        let browse_json = json!({
            "header": {
                "pageHeaderRenderer": {
                    "pageTitle": "Fladar",
                    "content": {
                        "pageHeaderViewModel": {
                            "image": {
                                "decoratedAvatarViewModel": {
                                    "avatar": {
                                        "avatarViewModel": {
                                            "image": {
                                                "sources": [{ "url": "https://yt3.ggpht.com/fladar=s160" }]
                                            }
                                        }
                                    }
                                }
                            },
                            "banner": {
                                "imageBannerViewModel": {
                                    "image": {
                                        "sources": [{ "url": "https://yt3.ggpht.com/banner=w2120" }]
                                    }
                                }
                            },
                            "metadata": {
                                "contentMetadataViewModel": {
                                    "metadataRows": [
                                        { "metadataParts": [{ "text": { "content": "@stopkranfadar32" } }] },
                                        {
                                            "metadataParts": [
                                                { "text": { "content": "512 тыс. подписчиков" } },
                                                { "text": { "content": "640 видео" } }
                                            ]
                                        }
                                    ]
                                }
                            }
                        }
                    }
                }
            },
            "contents": {
                "twoColumnBrowseResultsRenderer": {
                    "tabs": [{
                        "tabRenderer": {
                            "selected": true,
                            "content": {
                                "richGridRenderer": {
                                    "header": {
                                        "feedFilterChipBarRenderer": {
                                            "contents": [
                                                { "chipCloudChipRenderer": { "text": { "content": "Новые" }, "isSelected": true, "navigationEndpoint": { "continuationCommand": { "token": "tok_latest" } } } },
                                                { "chipCloudChipRenderer": { "text": { "content": "Популярные" }, "isSelected": false, "navigationEndpoint": { "continuationCommand": { "token": "tok_popular" } } } }
                                            ]
                                        }
                                    },
                                    "contents": [
                                        { "continuationItemRenderer": { "continuationEndpoint": { "continuationCommand": { "token": "next_page_tok_1" } } } }
                                    ]
                                }
                            }
                        }
                    }]
                }
            }
        });

        let hdr = parse_section_header(&browse_json);
        assert_eq!(hdr.title.as_deref(), Some("Fladar"));
        assert_eq!(
            hdr.subtitle.as_deref(),
            Some("@stopkranfadar32 · 512 тыс. подписчиков · 640 видео")
        );
        assert_eq!(
            hdr.avatar.as_deref(),
            Some("https://yt3.ggpht.com/fladar=s160")
        );
        assert_eq!(
            hdr.banner.as_deref(),
            Some("https://yt3.ggpht.com/banner=w2120")
        );
        assert_eq!(extract_continuation_token(&browse_json).as_deref(), Some("next_page_tok_1"));
        let chips = parse_filter_chips(&browse_json);
        assert_eq!(chips.len(), 2);
        assert_eq!(chips[0].label, "Новые");
        assert_eq!(chips[1].continuation.as_deref(), Some("tok_popular"));
    }

    #[test]
    fn parses_channel_subscription_state_from_header() {
        let classic = json!({
            "header": {
                "c4TabbedHeaderRenderer": {
                    "title": "Fladar",
                    "subscribeButton": {
                        "subscribeButtonRenderer": {
                            "subscribed": true,
                            "channelId": "UC1234567890"
                        }
                    }
                }
            }
        });
        assert_eq!(parse_section_header(&classic).subscribed, Some(true));

        let modern = json!({
            "header": {
                "pageHeaderRenderer": {
                    "content": {
                        "pageHeaderViewModel": {
                            "title": { "dynamicTextViewModel": { "text": { "content": "Fladar" } } },
                            "actions": {
                                "flexibleActionsViewModel": {
                                    "actionsRows": [
                                        {
                                            "actions": [
                                                {
                                                    "subscribeButtonViewModel": {
                                                        "subscribeButtonContent": {
                                                            "buttonText": "Подписаться",
                                                            "subscribed": false
                                                        }
                                                    }
                                                }
                                            ]
                                        }
                                    ]
                                }
                            }
                        }
                    }
                }
            }
        });
        assert_eq!(parse_section_header(&modern).subscribed, Some(false));
    }

    #[test]
    fn extracts_channel_pagination_ignoring_header_engagement_panel_and_parses_chip_bar_view_model() {
        let browse_json = json!({
            "contents": {
                "twoColumnBrowseResultsRenderer": {
                    "tabs": [
                        { "tabRenderer": { "title": "Главная", "selected": false } },
                        {
                            "tabRenderer": {
                                "title": "Видео",
                                "selected": true,
                                "content": {
                                    "richGridRenderer": {
                                        "header": {
                                            "chipBarViewModel": {
                                                "chips": [
                                                    {
                                                        "chipViewModel": {
                                                            "text": "Новые",
                                                            "selected": true,
                                                            "tapCommand": {
                                                                "innertubeCommand": {
                                                                    "continuationCommand": { "token": "tok_new" }
                                                                }
                                                            }
                                                        }
                                                    },
                                                    {
                                                        "chipViewModel": {
                                                            "text": "Популярные",
                                                            "selected": false,
                                                            "tapCommand": {
                                                                "innertubeCommand": {
                                                                    "continuationCommand": { "token": "tok_popular" }
                                                                }
                                                            }
                                                        }
                                                    },
                                                    {
                                                        "chipViewModel": {
                                                            "text": "Старые",
                                                            "selected": false,
                                                            "tapCommand": {
                                                                "innertubeCommand": {
                                                                    "continuationCommand": { "token": "tok_oldest" }
                                                                }
                                                            }
                                                        }
                                                    }
                                                ]
                                            }
                                        },
                                        "contents": [
                                            {
                                                "continuationItemRenderer": {
                                                    "continuationEndpoint": {
                                                        "continuationCommand": { "token": "REAL_VIDEOS_NEXT_PAGE_TOKEN" }
                                                    }
                                                }
                                            }
                                        ]
                                    }
                                }
                            }
                        }
                    ]
                }
            },
            "header": {
                "pageHeaderRenderer": {
                    "content": {
                        "pageHeaderViewModel": {
                            "description": {
                                "descriptionPreviewViewModel": {
                                    "rendererContext": {
                                        "commandContext": {
                                            "onTap": {
                                                "innertubeCommand": {
                                                    "showEngagementPanelEndpoint": {
                                                        "engagementPanel": {
                                                            "engagementPanelSectionListRenderer": {
                                                                "content": {
                                                                    "sectionListRenderer": {
                                                                        "contents": [
                                                                            {
                                                                                "itemSectionRenderer": {
                                                                                    "contents": [
                                                                                        {
                                                                                            "continuationItemRenderer": {
                                                                                                "continuationEndpoint": {
                                                                                                    "continuationCommand": { "token": "BAD_ABOUT_PANEL_TOKEN" }
                                                                                                }
                                                                                            }
                                                                                        }
                                                                                    ]
                                                                                }
                                                                            }
                                                                        ]
                                                                    }
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });

        assert_eq!(
            extract_continuation_token(&browse_json).as_deref(),
            Some("REAL_VIDEOS_NEXT_PAGE_TOKEN")
        );

        let chips = parse_filter_chips(&browse_json);
        assert_eq!(chips.len(), 3);
        assert_eq!(chips[0].label, "Новые");
        assert!(chips[0].selected);
        assert_eq!(chips[1].label, "Популярные");
        assert_eq!(chips[1].continuation.as_deref(), Some("tok_popular"));
        assert_eq!(chips[2].label, "Старые");
        assert_eq!(chips[2].continuation.as_deref(), Some("tok_oldest"));

        let reload_json = json!({
            "onResponseReceivedActions": [
                {
                    "reloadContinuationItemsCommand": {
                        "slot": "RELOAD_CONTINUATION_SLOT_HEADER",
                        "continuationItems": [
                            {
                                "chipBarViewModel": {
                                    "chips": [
                                        {
                                            "chipViewModel": {
                                                "text": "Новые",
                                                "selected": false,
                                                "tapCommand": { "innertubeCommand": { "continuationCommand": { "token": "tok_new_2" } } }
                                            }
                                        },
                                        {
                                            "chipViewModel": {
                                                "text": "Популярные",
                                                "selected": true,
                                                "tapCommand": { "innertubeCommand": { "continuationCommand": { "token": "tok_pop_2" } } }
                                            }
                                        }
                                    ]
                                }
                            }
                        ]
                    }
                },
                {
                    "reloadContinuationItemsCommand": {
                        "slot": "RELOAD_CONTINUATION_SLOT_BODY",
                        "continuationItems": [
                            {
                                "continuationItemRenderer": {
                                    "continuationEndpoint": {
                                        "continuationCommand": { "token": "POPULAR_PAGE_2_TOKEN" }
                                    }
                                }
                            }
                        ]
                    }
                }
            ]
        });
        assert_eq!(
            extract_continuation_token(&reload_json).as_deref(),
            Some("POPULAR_PAGE_2_TOKEN")
        );
        let reload_chips = parse_filter_chips(&reload_json);
        assert_eq!(reload_chips.len(), 2);
        assert!(reload_chips[1].selected);
        assert_eq!(reload_chips[1].label, "Популярные");
    }

    #[test]
    fn parses_modern_account_menu_uc_channel_from_manage_account_title_and_mix_playlist() {
        let account_json = json!({
            "responseContext": {
                "mainAppWebResponseContext": { "loggedOut": false }
            },
            "actions": [{
                "openPopupAction": {
                    "popup": {
                        "multiPageMenuRenderer": {
                            "header": {
                                "activeAccountHeaderRenderer": {
                                    "accountName": { "simpleText": "propanesmoker" },
                                    "channelHandle": { "simpleText": "@propanesmoker" },
                                    "accountPhoto": {
                                        "thumbnails": [{ "url": "https://yt3.ggpht.com/me=s88" }]
                                    },
                                    "manageAccountTitle": {
                                        "runs": [{
                                            "text": "Посмотреть канал",
                                            "navigationEndpoint": {
                                                "browseEndpoint": {
                                                    "browseId": "UC_MY_OWN_CHANNEL_12345"
                                                }
                                            }
                                        }]
                                    }
                                }
                            },
                            "sections": []
                        }
                    }
                }
            }]
        });
        assert!(!is_explicitly_logged_out(&account_json));
        let user = parse_account_menu(&account_json).expect("parsed modern account menu");
        assert_eq!(user.name, "propanesmoker");
        assert_eq!(user.channel_id.as_deref(), Some("UC_MY_OWN_CHANNEL_12345"));

        let mix_next = json!({
            "contents": {
                "twoColumnWatchNextResults": {
                    "playlist": {
                        "playlist": {
                            "title": "Джем – Phonk Playlist",
                            "ownerName": { "simpleText": "YouTube" },
                            "contents": [
                                {
                                    "playlistPanelVideoRenderer": {
                                        "videoId": "wj1ASnd27SQ",
                                        "title": { "simpleText": "1 HOUR AGGRESSIVE PHONK" },
                                        "longBylineText": { "runs": [{ "text": "Курседенок", "navigationEndpoint": { "browseEndpoint": { "browseId": "UChM_hC2c22dRIDUwD0MRz6w" } } }] },
                                        "lengthText": { "simpleText": "1:01:01" }
                                    }
                                }
                            ]
                        }
                    }
                }
            }
        });
        let (mix_title, mix_sub, mix_videos, _) = parse_mix_playlist_next(&mix_next);
        assert_eq!(mix_title.as_deref(), Some("Джем – Phonk Playlist"));
        assert_eq!(mix_sub.as_deref(), Some("YouTube"));
        assert_eq!(mix_videos.len(), 1);
        assert_eq!(mix_videos[0].id, "wj1ASnd27SQ");
        assert_eq!(mix_videos[0].duration_sec, 3661);
    }

    #[test]
    fn parse_playlist_browse_excludes_recommended_videos_shelf_and_its_continuation() {
        let own_playlist_json = json!({
            "contents": {
                "twoColumnBrowseResultsRenderer": {
                    "tabs": [{
                        "tabRenderer": {
                            "selected": true,
                            "content": {
                                "sectionListRenderer": {
                                    "contents": [
                                        {
                                            "itemSectionRenderer": {
                                                "contents": [{
                                                    "playlistVideoListRenderer": {
                                                        "contents": [
                                                            {
                                                                "playlistVideoRenderer": {
                                                                    "videoId": "dQw4w9WgXcQ",
                                                                    "title": { "runs": [{ "text": "Real Track 1" }] },
                                                                    "shortBylineText": { "runs": [{ "text": "Artist 1" }] },
                                                                    "lengthSeconds": "213"
                                                                }
                                                            },
                                                            {
                                                                "playlistVideoRenderer": {
                                                                    "videoId": "JkuUuym-2AQ",
                                                                    "title": { "runs": [{ "text": "Real Track 2" }] },
                                                                    "shortBylineText": { "runs": [{ "text": "Artist 2" }] },
                                                                    "lengthSeconds": "155"
                                                                }
                                                            }
                                                        ]
                                                    }
                                                }]
                                            }
                                        },
                                        {
                                            "itemSectionRenderer": {
                                                "targetId": "playlist-recommendations",
                                                "contents": [
                                                    {
                                                        "shelfRenderer": {
                                                            "title": { "simpleText": "Рекомендуемые видео" },
                                                            "content": {
                                                                "verticalListRenderer": {
                                                                    "items": [
                                                                        {
                                                                            "videoRenderer": {
                                                                                "videoId": "BADRECO1234",
                                                                                "title": { "simpleText": "Unrelated Recommended Video" },
                                                                                "ownerText": { "runs": [{ "text": "Random" }] }
                                                                            }
                                                                        }
                                                                    ]
                                                                }
                                                            }
                                                        }
                                                    },
                                                    {
                                                        "continuationItemRenderer": {
                                                            "continuationEndpoint": {
                                                                "continuationCommand": { "token": "BAD_RECOMMENDATION_CONT_TOKEN" }
                                                            }
                                                        }
                                                    }
                                                ]
                                            }
                                        }
                                    ]
                                }
                            }
                        }
                    }]
                }
            }
        });

        let (vids, cont) = parse_playlist_browse(&own_playlist_json);
        assert_eq!(vids.len(), 2);
        assert_eq!(vids[0].id, "dQw4w9WgXcQ");
        assert_eq!(vids[1].id, "JkuUuym-2AQ");
        assert_eq!(cont, None);
    }

    #[test]
    fn parser_fixes_live_case_channel_handle_engagement_panels_and_captions() {
        // 1. Russian case-insensitive LIVE badge ("В эфире")
        let lockup = json!({
            "lockupViewModel": {
                "contentId": "dQw4w9WgXcQ",
                "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
                "metadata": {
                    "lockupMetadataViewModel": {
                        "title": { "content": "Live Stream" }
                    }
                },
                "contentImage": {
                    "thumbnailViewModel": {
                        "overlays": [{
                            "thumbnailBottomOverlayViewModel": {
                                "badges": [{
                                    "thumbnailBadgeViewModel": {
                                        "text": "В эфире"
                                    }
                                }]
                            }
                        }]
                    }
                }
            }
        });
        let parsed_vid = parse_any_video(&lockup).expect("live video parsed");
        assert!(parsed_vid.is_live);

        // 2. Channel renderer handle with leading slash "/@handle"
        let ch_node = json!({
            "channelRenderer": {
                "channelId": "UC1234567890abcdef",
                "title": { "simpleText": "Test Channel" },
                "navigationEndpoint": {
                    "browseEndpoint": { "canonicalBaseUrl": "/@testchannel" }
                }
            }
        });
        let ch = parse_channel_renderer(&ch_node).expect("channel parsed");
        assert_eq!(ch.handle.as_deref(), Some("@testchannel"));

        // 3. extract_continuation_token skips plural "engagementPanels"
        let feed = json!({
            "contents": {
                "engagementPanels": [{
                    "continuationItemRenderer": {
                        "continuationEndpoint": {
                            "continuationCommand": { "token": "WRONG_PANEL_TOKEN" }
                        }
                    }
                }],
                "primary": {
                    "continuationItemRenderer": {
                        "continuationEndpoint": {
                            "continuationCommand": { "token": "RIGHT_FEED_TOKEN" }
                        }
                    }
                }
            }
        });
        assert_eq!(extract_continuation_token(&feed).as_deref(), Some("RIGHT_FEED_TOKEN"));

        // 4. parse_json3_captions filters music markers and leaves words empty when tOffsetMs absent
        let cap = json!({
            "events": [
                { "tStartMs": 1000, "dDurationMs": 1500, "segs": [{ "utf8": "[Музыка]" }] },
                { "tStartMs": 2000, "dDurationMs": 1500, "segs": [{ "utf8": "♪ ♫" }] },
                { "tStartMs": 3000, "dDurationMs": 2000, "segs": [{ "utf8": "Hello " }, { "utf8": "world" }] },
                { "tStartMs": 6000, "dDurationMs": 2000, "segs": [{ "utf8": "One " }, { "utf8": "two", "tOffsetMs": 800 }] }
            ]
        });
        let lines = parse_json3_captions(&cap.to_string());
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].text, "Hello world");
        assert!(lines[0].words.is_empty(), "manual captions without tOffsetMs should not fabricate stacked words");
        assert_eq!(lines[1].text, "One two");
        assert_eq!(lines[1].words.len(), 2);
        assert_eq!(lines[1].words[1].start_ms, 6800);
    }
}
