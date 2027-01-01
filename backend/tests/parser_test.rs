use image::{ImageBuffer, Rgba};
use personal_library::parser::cover::scale_cover_to_webp;
use personal_library::parser::parse_book_file;
use std::io::Write;
use zip::write::SimpleFileOptions;

fn build_sample_epub(path: &std::path::Path, include_valid_opf: bool) {
    let file = std::fs::File::create(path).unwrap();
    let mut zip = zip::ZipWriter::new(file);
    let opts = SimpleFileOptions::default();

    zip.start_file("META-INF/container.xml", opts).unwrap();
    zip.write_all(br#"<?xml version="1.0"?>
        <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
          <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
        </container>"#).unwrap();

    zip.start_file("OEBPS/content.opf", opts).unwrap();
    if include_valid_opf {
        zip.write_all(br#"<?xml version="1.0"?>
            <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
              <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                <dc:title>Rust in Practice</dc:title>
                <dc:creator>Jane Doe</dc:creator>
                <dc:language>zh-CN</dc:language>
                <dc:description>A concise systems book</dc:description>
              </metadata>
              <manifest>
                <item id="cover-img" href="cover.png" media-type="image/png" properties="cover-image"/>
                <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
              </manifest>
            </package>"#).unwrap();
        let mut png_bytes = Vec::new();
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_pixel(800, 1200, Rgba([20, 100, 200, 255]));
        img.write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png).unwrap();
        zip.start_file("OEBPS/cover.png", opts).unwrap();
        zip.write_all(&png_bytes).unwrap();
    } else {
        zip.write_all(b"<broken-xml").unwrap();
    }
    zip.finish().unwrap();
}

#[test]
fn parses_valid_epub_with_scaled_webp_cover_and_gracefully_degrades_malformed() {
    let dir = tempfile::tempdir().unwrap();

    let good = dir.path().join("good.epub");
    build_sample_epub(&good, true);
    let parsed = parse_book_file(&good, "epub", "fallback").unwrap();
    assert_eq!(parsed.title, "Rust in Practice");
    assert_eq!(parsed.authors, vec!["Jane Doe"]);
    assert!(parsed.cover_webp.is_some());
    let decoded = image::load_from_memory(parsed.cover_webp.as_ref().unwrap()).unwrap();
    assert_eq!(decoded.width(), 400);

    // Malformed OPF falls back to filename title instead of failing import
    let malformed = dir.path().join("bad_meta.epub");
    build_sample_epub(&malformed, false);
    let degraded = parse_book_file(&malformed, "epub", "My Fallback Book").unwrap();
    assert_eq!(degraded.title, "My Fallback Book");
    assert!(degraded.cover_webp.is_none());

    // Oversized dimensions rejected (decompression bomb protection)
    let mut bomb_png = Vec::new();
    let img: ImageBuffer<Rgba<u8>, Vec<u8>> = ImageBuffer::from_pixel(6100, 10, Rgba([0, 0, 0, 255]));
    img.write_to(&mut std::io::Cursor::new(&mut bomb_png), image::ImageFormat::Png).unwrap();
    assert!(scale_cover_to_webp(&bomb_png).is_err());
}
