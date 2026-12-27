use async_trait::async_trait;

use crate::adapters::{AdapterError, PrivacyAdapter, PrivacyOptions};

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const EXIF_HEADER: &[u8; 6] = b"Exif\0\0";
const ICC_HEADER: &[u8; 12] = b"ICC_PROFILE\0";

fn invalid() -> AdapterError {
    AdapterError("unparseable image".into())
}

#[derive(Clone, Copy)]
enum Endian {
    Little,
    Big,
}

fn u16_at(bytes: &[u8], offset: usize, endian: Endian) -> Result<u16, AdapterError> {
    let raw = bytes
        .get(offset..)
        .and_then(|rest| rest.get(..2))
        .ok_or_else(invalid)?;
    Ok(match endian {
        Endian::Little => u16::from_le_bytes([raw[0], raw[1]]),
        Endian::Big => u16::from_be_bytes([raw[0], raw[1]]),
    })
}

fn u32_at(bytes: &[u8], offset: usize, endian: Endian) -> Result<u32, AdapterError> {
    let raw = bytes
        .get(offset..)
        .and_then(|rest| rest.get(..4))
        .ok_or_else(invalid)?;
    Ok(match endian {
        Endian::Little => u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]),
        Endian::Big => u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]),
    })
}

fn push_u16(output: &mut Vec<u8>, value: u16, endian: Endian) {
    match endian {
        Endian::Little => output.extend_from_slice(&value.to_le_bytes()),
        Endian::Big => output.extend_from_slice(&value.to_be_bytes()),
    }
}

fn push_u32(output: &mut Vec<u8>, value: u32, endian: Endian) {
    match endian {
        Endian::Little => output.extend_from_slice(&value.to_le_bytes()),
        Endian::Big => output.extend_from_slice(&value.to_be_bytes()),
    }
}

/// Read only IFD0's orientation entry. All other EXIF fields, including GPS
/// pointers and their referenced data, are deliberately discarded.
fn orientation(tiff: &[u8]) -> Result<Option<(u16, Endian)>, AdapterError> {
    if tiff.len() < 8 {
        return Err(invalid());
    }
    let endian = match &tiff[..2] {
        b"II" => Endian::Little,
        b"MM" => Endian::Big,
        _ => return Err(invalid()),
    };
    if u16_at(tiff, 2, endian)? != 42 {
        return Err(invalid());
    }
    let ifd = u32_at(tiff, 4, endian)? as usize;
    if ifd == 0 {
        return Ok(None);
    }
    if ifd < 8 {
        return Err(invalid());
    }
    let count = u16_at(tiff, ifd, endian)? as usize;
    let entries = count
        .checked_mul(12)
        .and_then(|size| size.checked_add(2))
        .and_then(|size| ifd.checked_add(size))
        .ok_or_else(invalid)?;
    if entries.checked_add(4).is_none_or(|end| end > tiff.len()) {
        return Err(invalid());
    }
    let mut result = None;
    for index in 0..count {
        let entry = ifd + 2 + index * 12;
        if u16_at(tiff, entry, endian)? != 0x0112 {
            continue;
        }
        if result.is_some()
            || u16_at(tiff, entry + 2, endian)? != 3
            || u32_at(tiff, entry + 4, endian)? != 1
        {
            return Err(invalid());
        }
        let value = u16_at(tiff, entry + 8, endian)?;
        if !(1..=8).contains(&value) {
            return Err(invalid());
        }
        result = Some((value, endian));
    }
    Ok(result)
}

/// Build a minimal TIFF containing only the orientation tag. This avoids
/// retaining offsets or values from the original private EXIF payload.
fn minimal_tiff(value: u16, endian: Endian) -> Vec<u8> {
    let mut output = Vec::with_capacity(26);
    output.extend_from_slice(match endian {
        Endian::Little => b"II",
        Endian::Big => b"MM",
    });
    push_u16(&mut output, 42, endian);
    push_u32(&mut output, 8, endian);
    push_u16(&mut output, 1, endian);
    push_u16(&mut output, 0x0112, endian);
    push_u16(&mut output, 3, endian);
    push_u32(&mut output, 1, endian);
    push_u16(&mut output, value, endian);
    output.extend_from_slice(&[0, 0]);
    push_u32(&mut output, 0, endian);
    output
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    for byte in bytes {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb8_8320 & (0u32.wrapping_sub(crc & 1)));
        }
    }
    !crc
}

fn png_chunk(kind: [u8; 4], data: &[u8]) -> Result<Vec<u8>, AdapterError> {
    let length = u32::try_from(data.len()).map_err(|_| invalid())?;
    let mut output = Vec::with_capacity(data.len() + 12);
    output.extend_from_slice(&length.to_be_bytes());
    output.extend_from_slice(&kind);
    output.extend_from_slice(data);
    let crc = crc32(&output[4..]);
    output.extend_from_slice(&crc.to_be_bytes());
    Ok(output)
}

/// Pure PNG transformation. Metadata and unknown ancillary chunks are removed;
/// color and orientation preservation follows `PrivacyOptions`.
pub fn strip_png_metadata(bytes: &[u8], options: PrivacyOptions) -> Result<Vec<u8>, AdapterError> {
    if !bytes.starts_with(PNG_SIGNATURE) {
        return Err(invalid());
    }
    let mut output = PNG_SIGNATURE.to_vec();
    let mut position = PNG_SIGNATURE.len();
    let mut saw_header = false;
    let mut saw_data = false;
    let mut wrote_orientation = false;

    loop {
        let length_bytes = bytes
            .get(position..)
            .and_then(|rest| rest.get(..4))
            .ok_or_else(invalid)?;
        let length = u32::from_be_bytes([
            length_bytes[0],
            length_bytes[1],
            length_bytes[2],
            length_bytes[3],
        ]) as usize;
        let kind: [u8; 4] = bytes
            .get(position + 4..)
            .and_then(|rest| rest.get(..4))
            .ok_or_else(invalid)?
            .try_into()
            .map_err(|_| invalid())?;
        let data_start = position + 8;
        let data_end = data_start.checked_add(length).ok_or_else(invalid)?;
        let chunk_end = data_end.checked_add(4).ok_or_else(invalid)?;
        if chunk_end > bytes.len() {
            return Err(invalid());
        }
        let data = &bytes[data_start..data_end];
        let expected_crc = u32::from_be_bytes(
            bytes[data_end..chunk_end]
                .try_into()
                .map_err(|_| invalid())?,
        );
        if crc32(&bytes[position + 4..data_end]) != expected_crc {
            return Err(invalid());
        }
        if !saw_header {
            if &kind != b"IHDR" || length != 13 {
                return Err(invalid());
            }
            saw_header = true;
        } else if &kind == b"IHDR" {
            return Err(invalid());
        }

        if &kind == b"IEND" {
            if length != 0 || !saw_data || chunk_end != bytes.len() {
                return Err(invalid());
            }
            output.extend_from_slice(&bytes[position..chunk_end]);
            return Ok(output);
        }

        let keep = match &kind[..] {
            b"IHDR" | b"PLTE" | b"IDAT" => true,
            b"tEXt" | b"zTXt" | b"iTXt" | b"tIME" | b"pHYs" | b"sPLT" => false,
            b"eXIf" => {
                let orientation = orientation(data)?;
                if options.preserve_orientation && !wrote_orientation {
                    if let Some((value, endian)) = orientation {
                        output
                            .extend_from_slice(&png_chunk(*b"eXIf", &minimal_tiff(value, endian))?);
                        wrote_orientation = true;
                    }
                }
                false
            }
            b"iCCP" | b"sRGB" | b"gAMA" | b"cHRM" => options.preserve_color_profile,
            b"bKGD" | b"sBIT" | b"tRNS" | b"hIST" | b"sTER" | b"acTL" | b"fcTL" | b"fdAT" => true,
            _ if kind[0] & 0x20 == 0 => return Err(invalid()),
            _ => false,
        };
        if keep {
            output.extend_from_slice(&png_chunk(kind, data)?);
        }
        if &kind == b"IDAT" {
            saw_data = true;
        }
        position = chunk_end;
    }
}

fn jpeg_segment(marker: u8, data: &[u8]) -> Result<Vec<u8>, AdapterError> {
    let length = u16::try_from(data.len() + 2).map_err(|_| invalid())?;
    let mut output = vec![0xff, marker];
    output.extend_from_slice(&length.to_be_bytes());
    output.extend_from_slice(data);
    Ok(output)
}

/// Find the next real marker after a scan, ignoring stuffed bytes and restart
/// markers. Fill bytes are rejected rather than risking a lossy transformation.
fn next_jpeg_marker(bytes: &[u8], mut position: usize) -> Result<usize, AdapterError> {
    while position < bytes.len() {
        if bytes[position] != 0xff {
            position += 1;
            continue;
        }
        let next = *bytes.get(position + 1).ok_or_else(invalid)?;
        match next {
            0x00 => position += 2,
            0xd0..=0xd7 => position += 2,
            0xff => return Err(invalid()),
            _ => return Ok(position),
        }
    }
    Err(invalid())
}

/// Pure JPEG transformation. EXIF is reduced to orientation alone when that
/// option is enabled; ICC color profiles are retained only when requested.
pub fn strip_jpeg_metadata(bytes: &[u8], options: PrivacyOptions) -> Result<Vec<u8>, AdapterError> {
    if bytes.len() < 4 || bytes[..2] != [0xff, 0xd8] {
        return Err(invalid());
    }
    let mut output = bytes[..2].to_vec();
    let mut position = 2;
    let mut saw_frame = false;
    let mut saw_scan = false;
    let mut wrote_orientation = false;

    loop {
        if bytes.get(position) != Some(&0xff) {
            return Err(invalid());
        }
        let marker = *bytes.get(position + 1).ok_or_else(invalid)?;
        if marker == 0xd9 {
            if !saw_frame || !saw_scan || position + 2 != bytes.len() {
                return Err(invalid());
            }
            output.extend_from_slice(&[0xff, 0xd9]);
            return Ok(output);
        }
        if marker == 0x00 || marker == 0xff || marker == 0xd8 {
            return Err(invalid());
        }
        if marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            output.extend_from_slice(&bytes[position..position + 2]);
            position += 2;
            continue;
        }

        let length_bytes = bytes
            .get(position + 2..)
            .and_then(|rest| rest.get(..2))
            .ok_or_else(invalid)?;
        let length = u16::from_be_bytes([length_bytes[0], length_bytes[1]]) as usize;
        if length < 2 {
            return Err(invalid());
        }
        let end = position.checked_add(length + 2).ok_or_else(invalid)?;
        if end > bytes.len() {
            return Err(invalid());
        }
        let data = &bytes[position + 4..end];
        if matches!(marker, 0xc0..=0xcf) && !matches!(marker, 0xc4 | 0xc8 | 0xcc) {
            saw_frame = true;
        }
        let is_scan = marker == 0xda;
        saw_scan |= is_scan;

        let mut keep = true;
        let mut replacement = None;
        match marker {
            0xe1 if data.starts_with(EXIF_HEADER) => {
                let orientation = orientation(&data[EXIF_HEADER.len()..])?;
                keep = false;
                if options.preserve_orientation && !wrote_orientation {
                    if let Some((value, endian)) = orientation {
                        let mut exif = EXIF_HEADER.to_vec();
                        exif.extend_from_slice(&minimal_tiff(value, endian));
                        replacement = Some(jpeg_segment(marker, &exif)?);
                        wrote_orientation = true;
                    }
                }
            }
            0xe1 => keep = false,
            0xe2 if data.starts_with(ICC_HEADER) => {
                keep = options.preserve_color_profile;
            }
            0xe0 if data.starts_with(b"JFIF\0") => {}
            0xee if data.starts_with(b"Adobe") => {}
            0xe0..=0xef | 0xfe => keep = false,
            _ => {}
        }
        if keep {
            output.extend_from_slice(&bytes[position..end]);
        } else if let Some(replacement) = replacement {
            output.extend_from_slice(&replacement);
        }
        position = end;
        if is_scan {
            position = next_jpeg_marker(bytes, position)?;
        }
    }
}

/// Apply the local pure codec selected by the MIME essence.
pub fn strip_metadata_bytes(
    content_type: &str,
    bytes: &[u8],
    options: PrivacyOptions,
) -> Result<Vec<u8>, AdapterError> {
    let essence = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    match essence.as_str() {
        "image/png" => strip_png_metadata(bytes, options),
        "image/jpeg" | "image/jpg" => strip_jpeg_metadata(bytes, options),
        _ => Err(AdapterError("Unsupported privacy image format".into())),
    }
}

/// Dependency-free local privacy codec for PNG and JPEG fixtures and native
/// development. Unsupported formats fail closed instead of passing bytes through.
#[derive(Clone, Copy, Debug, Default)]
pub struct LocalPrivacyAdapter;

#[async_trait]
impl PrivacyAdapter for LocalPrivacyAdapter {
    async fn strip_metadata(
        &self,
        content_type: &str,
        bytes: &[u8],
    ) -> Result<Vec<u8>, AdapterError> {
        strip_metadata_bytes(content_type, bytes, PrivacyOptions::default())
    }

    async fn strip_metadata_with_options(
        &self,
        content_type: &str,
        bytes: &[u8],
        options: PrivacyOptions,
    ) -> Result<Vec<u8>, AdapterError> {
        strip_metadata_bytes(content_type, bytes, options)
    }
}
