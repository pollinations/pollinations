use base64::{engine::general_purpose::STANDARD, Engine as _};
use pollinations_media::{
    adapters::{PrivacyAdapter, PrivacyOptions},
    privacy_codec::{strip_jpeg_metadata, strip_png_metadata, LocalPrivacyAdapter},
};

fn decode(value: &str) -> Vec<u8> {
    let compact = value
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect::<String>();
    STANDARD.decode(compact.as_bytes()).unwrap()
}

fn png_fixture() -> Vec<u8> {
    decode(include_str!("fixtures/privacy.png.b64"))
}

fn jpeg_segment(marker: u8, data: &[u8]) -> Vec<u8> {
    let mut output = vec![0xff, marker];
    output.extend_from_slice(&((data.len() + 2) as u16).to_be_bytes());
    output.extend_from_slice(data);
    output
}

fn jpeg_fixture() -> Vec<u8> {
    let original = decode(include_str!("fixtures/privacy.jpg.b64"));
    let mut icc = b"ICC_PROFILE\0".to_vec();
    icc.extend_from_slice(&[1, 1]);
    icc.extend_from_slice(b"fixture color profile");
    let mut extra = jpeg_segment(0xe2, &icc);
    extra.extend_from_slice(&jpeg_segment(0xfe, b"private comment"));
    let scan = original
        .windows(2)
        .position(|window| window == [0xff, 0xda])
        .unwrap();
    let mut output = Vec::new();
    output.extend_from_slice(&original[..scan]);
    output.extend_from_slice(&extra);
    output.extend_from_slice(&original[scan..]);
    output
}

fn png_chunks(bytes: &[u8]) -> Vec<([u8; 4], Vec<u8>)> {
    let mut chunks = Vec::new();
    let mut position = 8;
    while position < bytes.len() {
        let length = u32::from_be_bytes(bytes[position..position + 4].try_into().unwrap()) as usize;
        let kind: [u8; 4] = bytes[position + 4..position + 8].try_into().unwrap();
        let data = bytes[position + 8..position + 8 + length].to_vec();
        chunks.push((kind, data));
        position += length + 12;
    }
    chunks
}

fn has_chunk(chunks: &[([u8; 4], Vec<u8>)], kind: &[u8; 4]) -> bool {
    chunks.iter().any(|(candidate, _)| candidate == kind)
}

fn no_private_options() -> PrivacyOptions {
    PrivacyOptions {
        preserve_orientation: false,
        preserve_color_profile: false,
    }
}

#[test]
fn png_codec_strips_private_chunks_and_honors_preservation_options() {
    let input = png_fixture();
    let cleaned = strip_png_metadata(&input, PrivacyOptions::default()).unwrap();
    let chunks = png_chunks(&cleaned);
    assert!(!has_chunk(&chunks, b"tEXt"));
    assert!(!has_chunk(&chunks, b"tIME"));
    assert!(has_chunk(&chunks, b"iCCP"));
    let exif = chunks
        .iter()
        .find(|(kind, _)| kind == b"eXIf")
        .map(|(_, data)| data)
        .unwrap();
    assert_eq!(exif.len(), 26);
    assert_eq!(&exif[18..20], &[6, 0]);
    assert!(!exif.windows(2).any(|window| window == [0x25, 0x88]));

    let mut with_palette = png_fixture();
    let iend = with_palette.len() - 12;
    with_palette.splice(
        iend..iend,
        [
            0, 0, 0, 15, 115, 80, 76, 84, 112, 114, 105, 118, 97, 116, 101, 0, 8, 255, 0, 0, 128,
            0, 1, 55, 209, 116, 100,
        ],
    );
    let cleaned_palette = strip_png_metadata(&with_palette, PrivacyOptions::default()).unwrap();
    assert!(!has_chunk(&png_chunks(&cleaned_palette), b"sPLT"));

    let stripped = strip_png_metadata(&input, no_private_options()).unwrap();
    let stripped_chunks = png_chunks(&stripped);
    assert!(!has_chunk(&stripped_chunks, b"eXIf"));
    assert!(!has_chunk(&stripped_chunks, b"iCCP"));
    assert!(!has_chunk(&stripped_chunks, b"tEXt"));
    assert!(has_chunk(&stripped_chunks, b"IDAT"));
    assert_eq!(
        strip_png_metadata(&cleaned, PrivacyOptions::default()).unwrap(),
        cleaned
    );
}

#[test]
fn jpeg_codec_removes_gps_and_comments_and_honors_color_options() {
    let input = jpeg_fixture();
    let cleaned = strip_jpeg_metadata(&input, PrivacyOptions::default()).unwrap();
    assert!(!cleaned
        .windows(b"private comment".len())
        .any(|window| window == b"private comment"));
    assert!(cleaned.windows(12).any(|window| window == b"ICC_PROFILE\0"));
    assert!(cleaned.windows(6).any(|window| window == b"Exif\0\0"));
    assert!(!cleaned
        .windows(4)
        .any(|window| window == [0x25, 0x88, 0x04, 0x00]));

    let stripped = strip_jpeg_metadata(&input, no_private_options()).unwrap();
    assert!(!stripped.windows(6).any(|window| window == b"Exif\0\0"));
    assert!(!stripped
        .windows(12)
        .any(|window| window == b"ICC_PROFILE\0"));
    assert!(!stripped
        .windows(b"private comment".len())
        .any(|window| window == b"private comment"));
    assert_eq!(
        strip_jpeg_metadata(&cleaned, PrivacyOptions::default()).unwrap(),
        cleaned
    );
}

#[tokio::test]
async fn local_adapter_uses_mime_essence_and_fails_closed() {
    let adapter = LocalPrivacyAdapter;
    let cleaned = adapter
        .strip_metadata("image/png; charset=binary", &png_fixture())
        .await
        .unwrap();
    assert!(!png_chunks(&cleaned).iter().any(|(kind, _)| kind == b"tEXt"));
    assert!(adapter
        .strip_metadata("image/gif", &png_fixture())
        .await
        .is_err());
    assert!(strip_png_metadata(b"not a png", PrivacyOptions::default()).is_err());
    assert!(strip_jpeg_metadata(&jpeg_fixture()[..20], PrivacyOptions::default()).is_err());

    let mut corrupt = png_fixture();
    corrupt[20] ^= 1;
    assert!(strip_png_metadata(&corrupt, PrivacyOptions::default()).is_err());
}
