use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::domain::HarnessKind;
use crate::error::{CoreError, RejectionCode};
use crate::harness_health::ModelInput;
use crate::ids::{ProjectId, SeatId};
use crate::policy::{AttachmentKind, FileMention, PromptAttachment};
use crate::runtime::AttachmentMode;
use crate::settings::GuildSettings;

pub const FILE_LIMIT: usize = 25 * 1024 * 1024;
pub const REMOTE_FILE_LIMIT: usize = 10 * 1024 * 1024;
pub const PROMPT_FILE_LIMIT: usize = 20;
pub const PROMPT_BYTES_LIMIT: u64 = 100 * 1024 * 1024;
pub const STORE_BYTES_LIMIT: u64 = 2 * 1024 * 1024 * 1024;
pub const CLAUDE_IMAGE_BASE64_LIMIT: u64 = 5_000_000;
pub const CLAUDE_NATIVE_BUDGET: u64 = 15 * 1024 * 1024;

/// All files of one message together. Grows with the largest single file the settings allow, so a file
/// that can be added can also be sent.
pub fn prompt_bytes_limit(settings: Option<&GuildSettings>) -> u64 {
    let largest = settings.map_or(0, |settings| {
        ["limits.attachmentLocalMb", "limits.attachmentRemoteMb"]
            .into_iter()
            .map(|key| settings.effective_u64(key, None).clamp(5, 250) * 1024 * 1024)
            .max()
            .unwrap_or(0)
    });
    PROMPT_BYTES_LIMIT.max(largest * 2)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PromptFilesTarget {
    pub project_id: ProjectId,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub seat_id: Option<SeatId>,
}

#[derive(Debug, Default, Serialize)]
pub struct PickedPromptFiles {
    pub attachments: Vec<PromptAttachment>,
    pub mentions: Vec<FileMention>,
    pub refused: Vec<RefusedPromptFile>,
}

#[derive(Debug, Serialize)]
pub struct RefusedPromptFile {
    pub name: String,
    pub reason: PromptFileRefusal,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptFileRefusal {
    Folder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandedOver {
    Native,
    Path,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentReceipt {
    pub attachment_id: String,
    pub handed_over: HandedOver,
}

pub type AttachmentSupport = BTreeMap<AttachmentKind, AttachmentMode>;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AcpAttachmentCapabilities {
    pub image: bool,
    pub audio: bool,
    pub embedded: bool,
    pub links: bool,
}

impl AcpAttachmentCapabilities {
    pub fn support(self) -> AttachmentSupport {
        use AttachmentKind::*;
        use AttachmentMode::*;
        [
            (Image, self.image),
            (Audio, self.audio),
            (Video, self.embedded),
            (Pdf, self.embedded),
            (Text, self.embedded),
            (Other, false),
        ]
        .into_iter()
        .map(|(kind, native)| (kind, if native || self.links { Native } else { Path }))
        .collect()
    }
}

pub fn attachment_support(
    harness: HarnessKind,
    inputs: Option<&[ModelInput]>,
) -> AttachmentSupport {
    use AttachmentKind::*;
    use AttachmentMode::*;
    let permits = |input| inputs.is_none_or(|inputs| inputs.contains(&input));
    let native = |kind| match (harness, kind) {
        (HarnessKind::Codex | HarnessKind::ClaudeCode, Image) => permits(ModelInput::Image),
        (HarnessKind::ClaudeCode, Pdf) => permits(ModelInput::Pdf),
        _ => false,
    };
    [Image, Audio, Video, Pdf, Text, Other]
        .into_iter()
        .map(|kind| (kind, if native(kind) { Native } else { Path }))
        .collect()
}

pub fn planned_handover(
    file: &PromptAttachment,
    harness: HarnessKind,
    support: &AttachmentSupport,
    remaining: &mut u64,
) -> HandedOver {
    let encoded = file.size_bytes.div_ceil(3) * 4 + 256;
    let image_supported = matches!(
        file.mime.as_str(),
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    );
    let fits = match harness {
        HarnessKind::ClaudeCode => {
            encoded <= *remaining
                && (file.kind == AttachmentKind::Pdf
                    || (image_supported && encoded <= CLAUDE_IMAGE_BASE64_LIMIT))
        }
        HarnessKind::Codex => image_supported,
        HarnessKind::Acp | HarnessKind::Grok => encoded <= *remaining,
        _ => true,
    };
    if support.get(&file.kind) == Some(&AttachmentMode::Native) && fits {
        if matches!(
            harness,
            HarnessKind::ClaudeCode | HarnessKind::Acp | HarnessKind::Grok
        ) {
            *remaining -= encoded;
        }
        HandedOver::Native
    } else {
        HandedOver::Path
    }
}

pub fn too_large() -> CoreError {
    CoreError::rejected(
        RejectionCode::AttachmentTooLarge,
        "Attachment exceeds the byte limit",
    )
}

pub fn too_many() -> CoreError {
    CoreError::rejected(
        RejectionCode::TooManyAttachments,
        "A prompt may include at most 20 files",
    )
}

pub fn unreadable() -> CoreError {
    CoreError::rejected(
        RejectionCode::AttachmentUnreadable,
        "Attachment could not be read",
    )
}

pub fn incomplete() -> CoreError {
    CoreError::rejected(
        RejectionCode::AttachmentIncomplete,
        "The upload stopped before all of the file arrived",
    )
}

pub fn cleaned_name(name: &str) -> String {
    let name = name.rsplit(['/', '\\', ':']).next().unwrap_or_default();
    let cleaned: String = crate::redaction::strip_bidi_overrides(name).chars()
        .filter(|ch| !ch.is_control() && !matches!(ch, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{206f}'))
        .map(|ch| if "<>\"|?*".contains(ch) { '_' } else { ch })
        .take(160).collect();
    let cleaned = cleaned.trim_matches(|ch: char| ch == '.' || ch.is_whitespace());
    if cleaned.is_empty() {
        "attachment".into()
    } else {
        cleaned.into()
    }
}

pub struct DetectedType {
    pub mime: &'static str,
    pub kind: AttachmentKind,
    pub extension: Option<&'static str>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

pub fn detect(bytes: &[u8]) -> DetectedType {
    use AttachmentKind::{Audio, Image, Other, Pdf, Text, Video};
    let starts = |magic: &[u8]| bytes.starts_with(magic);
    let (mime, kind, extension, dimensions) = if starts(b"\x89PNG\r\n\x1a\n") {
        ("image/png", Image, Some("png"), png_size(bytes))
    } else if starts(b"\xff\xd8\xff") {
        ("image/jpeg", Image, Some("jpg"), jpeg_size(bytes))
    } else if starts(b"GIF87a") || starts(b"GIF89a") {
        ("image/gif", Image, Some("gif"), le_size(bytes, 6))
    } else if starts(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        ("image/webp", Image, Some("webp"), webp_size(bytes))
    } else if starts(b"BM") && bytes.len() >= 26 {
        ("image/bmp", Image, Some("bmp"), bmp_size(bytes))
    } else if starts(b"II*\0") || starts(b"MM\0*") {
        ("image/tiff", Image, Some("tiff"), tiff_size(bytes))
    } else if starts(b"%PDF-") {
        ("application/pdf", Pdf, Some("pdf"), None)
    } else if starts(b"RIFF") && bytes.get(8..12) == Some(b"WAVE") {
        ("audio/wav", Audio, Some("wav"), None)
    } else if starts(b"fLaC") {
        ("audio/flac", Audio, Some("flac"), None)
    } else if starts(b"ID3") || (bytes.len() >= 4 && bytes[0] == 255 && bytes[1] & 0xe6 == 0xe2) {
        ("audio/mpeg", Audio, Some("mp3"), None)
    } else if starts(b"OggS") && bytes.get(28..36) == Some(b"OpusHead") {
        ("audio/ogg", Audio, Some("opus"), None)
    } else if starts(b"OggS") && bytes.get(28..35) == Some(b"\x01vorbis") {
        ("audio/ogg", Audio, Some("ogg"), None)
    } else if starts(b"RIFF") && bytes.get(8..12) == Some(b"AVI ") {
        ("video/x-msvideo", Video, Some("avi"), None)
    } else if bytes.get(4..8) == Some(b"ftyp") {
        match bytes.get(8..12) {
            Some(b"qt  ") => ("video/quicktime", Video, Some("mov"), None),
            Some(b"M4A ") => ("audio/mp4", Audio, Some("m4a"), None),
            Some(b"isom" | b"iso2" | b"mp41" | b"mp42" | b"avc1" | b"M4V " | b"dash") => {
                ("video/mp4", Video, Some("mp4"), None)
            }
            _ => ("application/octet-stream", Other, None, None),
        }
    } else if starts(b"\x1a\x45\xdf\xa3")
        && bytes[..bytes.len().min(256)]
            .windows(4)
            .any(|word| word == b"webm")
    {
        ("video/webm", Video, Some("webm"), None)
    } else if let Some(text) = plain_text(bytes) {
        if text.starts_with("<svg") || (text.starts_with("<?xml") && text.contains("<svg")) {
            ("image/svg+xml", Text, None, None)
        } else {
            // Plain text opens in a text editor even if the original name is a script extension.
            ("text/plain", Text, None, None)
        }
    } else {
        ("application/octet-stream", Other, None, None)
    };
    let (width, height) = dimensions.filter(|(w, h)| *w > 0 && *h > 0).unzip();
    DetectedType {
        mime,
        kind,
        extension,
        width,
        height,
    }
}

fn plain_text(bytes: &[u8]) -> Option<&str> {
    let text = std::str::from_utf8(bytes)
        .ok()?
        .trim_start_matches('\u{feff}')
        .trim_start();
    (!text
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\t' | '\n' | '\r')))
    .then_some(text)
}

fn png_size(bytes: &[u8]) -> Option<(u32, u32)> {
    (bytes.get(12..16)? == b"IHDR").then_some(())?;
    Some((
        u32::from_be_bytes(bytes.get(16..20)?.try_into().ok()?),
        u32::from_be_bytes(bytes.get(20..24)?.try_into().ok()?),
    ))
}

fn le_size(bytes: &[u8], at: usize) -> Option<(u32, u32)> {
    Some((
        u16::from_le_bytes(bytes.get(at..at + 2)?.try_into().ok()?).into(),
        u16::from_le_bytes(bytes.get(at + 2..at + 4)?.try_into().ok()?).into(),
    ))
}

fn bmp_size(bytes: &[u8]) -> Option<(u32, u32)> {
    let header = u32::from_le_bytes(bytes.get(14..18)?.try_into().ok()?);
    if header == 12 {
        return le_size(bytes, 18);
    }
    if header < 40 {
        return None;
    }
    let width = i32::from_le_bytes(bytes.get(18..22)?.try_into().ok()?);
    let height = i32::from_le_bytes(bytes.get(22..26)?.try_into().ok()?);
    Some((width.try_into().ok()?, height.unsigned_abs()))
}

fn jpeg_size(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut at = 2;
    let bytes = &bytes[..bytes.len().min(1024 * 1024)];
    while *bytes.get(at)? == 255 {
        at += 1;
        match *bytes.get(at)? {
            255 => continue,
            0xda | 0xd9 => return None,
            0xc0..=0xcf if !matches!(bytes[at], 0xc4 | 0xc8 | 0xcc) => {
                let height = u16::from_be_bytes(bytes.get(at + 4..at + 6)?.try_into().ok()?);
                let width = u16::from_be_bytes(bytes.get(at + 6..at + 8)?.try_into().ok()?);
                return Some((width.into(), height.into()));
            }
            _ => {
                let length = u16::from_be_bytes(bytes.get(at + 1..at + 3)?.try_into().ok()?);
                if length < 2 {
                    return None;
                }
                at += 1 + usize::from(length);
            }
        }
    }
    None
}

fn webp_size(bytes: &[u8]) -> Option<(u32, u32)> {
    match bytes.get(12..16)? {
        b"VP8X" => {
            let read = |at| {
                Some(
                    u32::from_le_bytes([
                        *bytes.get(at)?,
                        *bytes.get(at + 1)?,
                        *bytes.get(at + 2)?,
                        0,
                    ]) + 1,
                )
            };
            Some((read(24)?, read(27)?))
        }
        b"VP8 " if bytes.get(23..26)? == b"\x9d\x01\x2a" => {
            let (width, height) = le_size(bytes, 26)?;
            Some((width & 0x3fff, height & 0x3fff))
        }
        b"VP8L" if *bytes.get(20)? == 0x2f => {
            let bits = u32::from_le_bytes(bytes.get(21..25)?.try_into().ok()?);
            Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
        }
        _ => None,
    }
}

fn tiff_size(bytes: &[u8]) -> Option<(u32, u32)> {
    let le = bytes.starts_with(b"II");
    let short = |at| {
        let raw = bytes.get(at..at + 2)?.try_into().ok()?;
        Some(if le {
            u16::from_le_bytes(raw)
        } else {
            u16::from_be_bytes(raw)
        })
    };
    let long = |at| {
        let raw = bytes.get(at..at + 4)?.try_into().ok()?;
        Some(if le {
            u32::from_le_bytes(raw)
        } else {
            u32::from_be_bytes(raw)
        })
    };
    let ifd = usize::try_from(long(4)?).ok()?;
    if ifd > bytes.len().saturating_sub(2) {
        return None;
    }
    let mut dimensions = (None, None);
    for i in 0..usize::from(short(ifd)?).min(1024) {
        let entry = ifd + 2 + i * 12;
        let tag = short(entry)?;
        let dest = match tag {
            256 => &mut dimensions.0,
            257 => &mut dimensions.1,
            _ => continue,
        };
        if long(entry + 4)? != 1 {
            continue;
        }
        *dest = match short(entry + 2)? {
            3 => short(entry + 8).map(u32::from),
            4 => long(entry + 8),
            _ => None,
        };
    }
    Some((dimensions.0?, dimensions.1?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_message_takes_at_least_two_of_the_largest_files() {
        use crate::setting_specs::SettingValue;
        const MB: u64 = 1024 * 1024;
        assert_eq!(prompt_bytes_limit(None), 100 * MB);
        let mut settings = GuildSettings::default();
        assert_eq!(prompt_bytes_limit(Some(&settings)), 100 * MB);
        settings
            .options
            .insert("limits.attachmentLocalMb".into(), SettingValue::int(250));
        assert_eq!(prompt_bytes_limit(Some(&settings)), 500 * MB);
    }

    #[test]
    fn content_wins_and_svg_remains_text() {
        assert_eq!(cleaned_name("C:\\folder/../\u{202e}hello.png"), "hello.png");
        assert_eq!(cleaned_name(&"字".repeat(170)).chars().count(), 160);
        assert_eq!(detect(b"MZ\0").extension, None);
        assert_eq!(detect(b"<svg />").kind, AttachmentKind::Text);
        assert_eq!(detect(b"GIF89a\x10\0\x20\0").width, Some(16));
        assert_eq!(detect(b"GIF89a\x10\0\x20\0").height, Some(32));
    }
}
