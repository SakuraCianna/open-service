#[allow(dead_code)]
#[path = "../../../shared/i18n.rs"]
mod i18n;
#[allow(dead_code)]
#[path = "../src/mail.rs"]
mod mail;

use std::{
    fs, io,
    path::{Path, PathBuf},
};

fn ordinary_directory(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    let mut redirected = metadata.file_type().is_symlink();
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        redirected |= metadata.file_attributes() & 0x400 != 0;
    }
    if redirected || !metadata.is_dir() {
        return Err(io::Error::other(
            "Preview directory cannot be a link or reparse point",
        ));
    }
    Ok(())
}

fn preview_directory() -> io::Result<PathBuf> {
    let project = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    for ancestor in project.ancestors().collect::<Vec<_>>().into_iter().rev() {
        ordinary_directory(ancestor)?;
    }
    let mut directory = project.to_path_buf();
    for part in ["target", "previews"] {
        directory.push(part);
        match fs::symlink_metadata(&directory) {
            Ok(_) => ordinary_directory(&directory)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => fs::create_dir(&directory)?,
            Err(error) => return Err(error),
        }
    }
    Ok(directory)
}

fn write_preview(directory: &Path, name: &str, html: &str) -> io::Result<()> {
    let file = directory.join(name);
    if let Ok(metadata) = fs::symlink_metadata(&file) {
        let mut redirected = metadata.file_type().is_symlink();
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            redirected |= metadata.file_attributes() & 0x400 != 0;
        }
        if redirected || !metadata.is_file() {
            return Err(io::Error::other("Preview output is not an ordinary file"));
        }
    }
    fs::write(file, html)
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let directory = preview_directory()?;
    for locale in [i18n::Locale::ZhCn, i18n::Locale::En] {
        let invite = mail::preview_invite(locale, "friend@example.invalid", "123456", 50, "https://example.invalid/").map_err(io::Error::other)?;
        let verification = mail::preview_verification(locale, "friend@example.invalid", "K8P4N6", "change_password", "https://example.invalid/").map_err(io::Error::other)?;
        for (name, preview) in [("invite", invite), ("verification", verification)] {
            write_preview(&directory, &format!("{name}.{}.html", locale.as_str()), &preview.html)?;
            write_preview(&directory, &format!("{name}.{}.txt", locale.as_str()), &format!("{}\n\n{}", preview.subject, preview.plain_text))?;
        }
    }
    let invite = mail::render_invite_html(
        "friend@example.invalid",
        "123456",
        50,
        "https://example.invalid/",
    )
    .map_err(io::Error::other)?;
    let verification = mail::render_verification_html(
        "friend@example.invalid",
        "K8P4N6",
        "change_password",
        "https://example.invalid/",
    )
    .map_err(io::Error::other)?;
    write_preview(&directory, "invite.html", &invite)?;
    write_preview(&directory, "verification.html", &verification)?;
    println!("Preview only: target/previews/invite.html and verification.html (no email sent)");
    Ok(())
}
