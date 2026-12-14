//! Tests of the template pool.

use super::*;

fn shape(vcpus: u8, memory_mib: u32) -> Shape {
    Shape::new(vcpus, memory_mib)
}

fn template(shape: Shape) -> Template {
    Template {
        dir: PathBuf::from("/nowhere"),
        inputs: Inputs {
            format: FORMAT,
            shape,
            files: Vec::new(),
            boot_args: String::new(),
            networked: false,
            memory: String::new(),
            runtime: String::new(),
            ready_port: 52,
        },
        footprint: shape.bytes(),
    }
}

#[test]
fn a_template_retry_does_not_pin_the_image_for_disk_relief() {
    let image = ImageId([7; 32]);
    let small = Shape {
        image: Some(image),
        ..shape(1, 512)
    };
    let large = Shape { vcpus: 2, ..small };
    let mut pool = Pool::new([]);
    let now = Instant::now();
    assert!(pool.want(small, now));
    assert!(pool.images().contains(&image));
    pool.put_off(small, now);
    assert!(pool.images().is_empty());
    assert!(!pool.want(small, now), "the retry delay still applies");

    assert!(pool.want(large, now));
    pool.built(large, Err("build failed".into()), now);
    assert!(pool.images().is_empty());

    let retry = now + RETRY_AFTER;
    assert!(pool.want(small, retry));
    assert!(pool.want(large, retry));
    pool.put_off(large, retry);
    assert!(pool.images().contains(&image), "another build needs it");
    pool.built(small, Ok(template(small)), retry);
    assert!(pool.images().contains(&image), "a ready template needs it");
    assert!(pool.retire(small).is_some());
    assert!(pool.images().is_empty());
}

#[test]
fn kept_shapes_parse_with_an_optional_ready_count() {
    let keep: Keep = "1x512:16".parse().unwrap();
    assert_eq!((keep.shape, keep.ready), (shape(1, 512), 16));
    assert_eq!("2x1024".parse::<Keep>().unwrap().ready, 0);
    for bad in ["1x512:", "1x512:-1", "1x512:a", "1x64:2"] {
        assert!(bad.parse::<Keep>().is_err(), "{bad}");
    }
}

/// A build books its disk at the most it may take, since its guest writes
/// to it while it boots, its copy of the kernel at the size of its data,
/// and its snapshot.
#[test]
fn a_build_books_its_disk_its_kernel_copy_and_its_snapshot() {
    const MIB: u64 = 1 << 20;
    let dir = tempfile::tempdir().unwrap();
    let image = dir.path().join("base.img");
    let file = fs::File::create(&image).unwrap();
    // 8 MiB written, then a 64 MiB hole.
    std::io::Write::write_all(&mut &file, &vec![7; 8 << 20]).unwrap();
    file.set_len(72 * MIB).unwrap();
    file.sync_all().unwrap();
    let kernel = dir.path().join("vmlinux");
    let kernel_file = fs::File::create(&kernel).unwrap();
    std::io::Write::write_all(&mut &kernel_file, &vec![9; 16 << 20]).unwrap();
    kernel_file.set_len(80 * MIB).unwrap();
    kernel_file.sync_all().unwrap();
    let booked = build_disk(shape(1, 1), &image, &kernel, 4096, 2, MIB).unwrap();
    let disk = crate::disk_growth::disk_bound(72 * MIB, 4096);
    let snapshot = DiskSpace::save(2 * MIB + MIB).bytes;
    assert!(
        (disk + 16 * MIB + snapshot..disk + 17 * MIB + snapshot).contains(&booked.bytes),
        "a 72 MiB disk, 16 MiB of kernel and its snapshot: {booked:?}"
    );
    assert!(booked.inodes > DiskSpace::save(0).inodes, "{booked:?}");
    let missing = dir.path().join("missing");
    assert!(build_disk(shape(1, 1), &image, &missing, 4096, 1, 0).is_err());
    assert!(build_disk(shape(1, 1), &missing, &kernel, 4096, 1, 0).is_err());
}

/// On a filesystem that allocates in large clusters, such as ext4 with
/// bigalloc, every data range of a sparse kernel takes whole clusters.
#[test]
fn sparse_copies_are_booked_in_whole_allocation_units() {
    const MIB: u64 = 1 << 20;
    let dir = tempfile::tempdir().unwrap();
    let image = dir.path().join("base.img");
    fs::File::create(&image).unwrap().set_len(MIB).unwrap();
    let kernel = dir.path().join("vmlinux");
    let file = fs::File::create(&kernel).unwrap();
    // Eight 4 KiB data ranges, 4 MiB apart.
    for range in 0..8 {
        std::os::unix::fs::FileExt::write_all_at(&file, &[7; 4096], range * 4 * MIB).unwrap();
    }
    file.set_len(32 * MIB).unwrap();
    file.sync_all().unwrap();
    let snapshot = DiskSpace::save(shape(1, 1).bytes()).bytes;
    let booked = build_disk(shape(1, 1), &image, &kernel, MIB, 1, 0).unwrap();
    assert_eq!(
        booked.bytes - snapshot - crate::disk_growth::disk_bound(MIB, MIB),
        8 * MIB,
        "one 1 MiB cluster per range"
    );
}

#[test]
fn shapes_parse_and_print_alike() {
    let parsed: Shape = "2x1024".parse().unwrap();
    assert_eq!(parsed, shape(2, 1024));
    assert_eq!(parsed.to_string(), "2x1024");
    let scratch: Shape = "2x1024+scratch".parse().unwrap();
    assert_eq!(
        scratch,
        Shape {
            scratch_disk: true,
            ..shape(2, 1024)
        }
    );
    assert_eq!(scratch.to_string(), "2x1024+scratch");
    let image = ImageId([7; 32]);
    let both = Shape {
        image: Some(image),
        ..scratch
    };
    assert_eq!(both.to_string().parse::<Shape>().unwrap(), both);
    assert!(both.to_string().ends_with("+scratch"), "{both}");
    for bad in [
        "2",
        "x1024",
        "0x1024",
        "2x64",
        "2x1024x1",
        "ax1024",
        "2x1024+",
        "2x1024+scratch+scratch",
        "+scratch",
    ] {
        assert!(bad.parse::<Shape>().is_err(), "{bad}");
    }
}

/// A restore keeps the drive its template booted with, so a sandbox
/// asking for a scratch disk has a shape of its own, whose template's VM
/// boots with a scratch drive, and other shapes' do not.
#[test]
fn a_scratch_shape_has_its_own_template_booted_with_a_scratch_drive() {
    let config =
        crate::protocol::SandboxConfig::new(2, 1024, crate::protocol::SleepConfig::default());
    let durable = Shape::of(&config);
    let scratch = Shape::of(&config.clone().with_scratch_disk(true));
    assert!(!durable.scratch_disk);
    assert!(scratch.scratch_disk);
    assert_ne!(durable, scratch, "each restores only its own template");

    let dir = tempfile::tempdir().unwrap();
    let file = |name: &str| {
        let path = dir.path().join(name);
        fs::write(&path, name).unwrap();
        path
    };
    let sources = Sources {
        kernel: file("vmlinux"),
        base_image: file("base.img"),
        rootfs: Arc::new(
            Cache::open(
                dir.path().join("rootfs"),
                PoolConfig::UNUSED_AFTER,
                crate::state::Ownership::detached(),
            )
            .unwrap(),
        ),
        depends_on: Vec::new(),
        boot_args: String::new(),
        networked: false,
        memory: String::new(),
        runtime: String::new(),
        ready_port: 52,
        hashes: Hashes::default(),
    };
    let drive = |shape: Shape| {
        let (_, spec) = template_vm(dir.path(), "template-x", shape, 1000, &sources);
        assert_eq!(spec.drives.len(), 1);
        assert!(!spec.drives[0].read_only);
        spec.drives[0].scratch
    };
    assert!(drive(scratch));
    assert!(!drive(durable));

    let (one, other) = (
        sources.inputs(durable).unwrap(),
        sources.inputs(scratch).unwrap(),
    );
    assert_ne!(one.key(), other.key());
    assert_ne!(one.dir_name(), other.dir_name());
    assert!(other.dir_name().starts_with("2x1024+scratch-"));
}

/// One build per shape at a time; a failed build waits before the next
/// try; a ready template is handed out until it turns out stale, and
/// only the template found stale is forgotten.
#[test]
fn the_pool_builds_each_shape_once_and_retries_after_a_pause() {
    let start = Instant::now();
    let small = shape(1, 512);
    let mut pool = Pool::new([]);
    assert!(pool.take(small, start).1, "first use builds");
    assert!(!pool.take(small, start).1, "already building");
    assert!(!pool.want(small, start));

    pool.built(small, Err("boom".into()), start);
    assert!(!pool.take(small, start).1, "failed just now");
    let later = start + RETRY_AFTER;
    assert!(pool.take(small, later).1, "tried again later");

    pool.built(small, Ok(template(small)), later);
    let (ready, build) = pool.take(small, later);
    let ready = ready.unwrap();
    assert!(!build);
    assert_eq!(pool.status()[0].state, TemplateState::Ready);

    // A newer template replaces the old one; the old one turning out
    // stale afterwards must not forget the newer.
    pool.built(small, Ok(template(small)), later);
    assert!(!pool.stale(&ready, later));
    assert!(pool.take(small, later).0.is_some());

    let newer = pool.take(small, later).0.unwrap();
    assert!(pool.stale(&newer, later), "stale: rebuild");
    let (none, build) = pool.take(small, later);
    assert!(none.is_none() && !build, "already building");
    assert_eq!(pool.status()[0].state, TemplateState::Building);
}

/// A file rewritten in place with its length and modification time
/// kept is another input; one only touched is not.
#[test]
fn inputs_follow_file_contents() {
    let dir = tempfile::tempdir().unwrap();
    let file = |name: &str, text: &str| {
        let path = dir.path().join(name);
        fs::write(&path, text).unwrap();
        path
    };
    let sources = Sources {
        kernel: file("vmlinux", "kernel"),
        base_image: file("base.img", "base one"),
        rootfs: Arc::new(
            Cache::open(
                dir.path().join("rootfs"),
                PoolConfig::UNUSED_AFTER,
                crate::state::Ownership::detached(),
            )
            .unwrap(),
        ),
        depends_on: Vec::new(),
        boot_args: String::new(),
        networked: false,
        memory: String::new(),
        runtime: String::new(),
        ready_port: 52,
        hashes: Hashes::default(),
    };
    let small = shape(1, 512);
    let before = sources.inputs(small).unwrap();
    assert_eq!(sources.inputs(small).unwrap(), before);

    let modified = fs::metadata(&sources.base_image)
        .unwrap()
        .modified()
        .unwrap();
    fs::write(&sources.base_image, "base two").unwrap();
    fs::File::options()
        .write(true)
        .open(&sources.base_image)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    let rewritten = sources.inputs(small).unwrap();
    assert_ne!(
        rewritten.key(),
        before.key(),
        "same length and mtime, new content"
    );

    fs::write(&sources.base_image, "base one").unwrap();
    assert_eq!(
        sources.inputs(small).unwrap(),
        before,
        "the same content again"
    );
}

/// A stored image is named by its id, the hash the cache checked it
/// against: never read again, and unchanged by creates marking it used.
#[tokio::test]
async fn a_stored_image_is_named_by_its_id_and_never_read() {
    let dir = tempfile::tempdir().unwrap();
    let file = |name: &str, text: &str| {
        let path = dir.path().join(name);
        fs::write(&path, text).unwrap();
        path
    };
    let store = crate::store::Directory::new(dir.path().join("store"));
    let image = store
        .put_rootfs(&file("built.ext4", "an image"))
        .await
        .unwrap();
    let rootfs = Arc::new(
        Cache::open(
            dir.path().join("rootfs"),
            PoolConfig::UNUSED_AFTER,
            crate::state::Ownership::detached(),
        )
        .unwrap(),
    );
    drop(rootfs.get(image, &store).await.unwrap());
    let sources = Sources {
        kernel: file("vmlinux", "kernel"),
        base_image: file("base.img", "base one"),
        rootfs: Arc::clone(&rootfs),
        depends_on: Vec::new(),
        boot_args: String::new(),
        networked: false,
        memory: String::new(),
        runtime: String::new(),
        ready_port: 52,
        hashes: Hashes::default(),
    };
    let stored = Shape {
        image: Some(image),
        ..shape(1, 512)
    };
    let before = sources.inputs(stored).unwrap();
    assert_eq!(before.files[1].path, rootfs.path(image));
    assert_eq!(before.files[1].len, 8);
    assert_eq!(
        before.files[1].blake3,
        blake3::hash(b"an image").to_hex().as_str()
    );

    // A create marks it used, on a mark of its own: the image's file is
    // left as it was, and its inputs still come from its id.
    let modified = || {
        fs::metadata(rootfs.path(image))
            .unwrap()
            .modified()
            .unwrap()
    };
    let unused = modified();
    std::thread::sleep(Duration::from_millis(20));
    drop(rootfs.hold(image).await.unwrap());
    assert_eq!(modified(), unused);
    assert_eq!(sources.inputs(stored).unwrap(), before);
    assert!(!sources.hashes.knows(&rootfs.path(image)), "never read");
}

/// The next agent knows the hashes of the files unchanged since the last
/// one read them, so it does not read them again, and forgets those of
/// files changed since. A list it cannot read keeps none.
#[test]
fn hashes_are_kept_for_the_next_agent() {
    let dir = tempfile::tempdir().unwrap();
    let templates = dir.path().join("templates");
    let file = |name: &str, text: &str| {
        let path = dir.path().join(name);
        fs::write(&path, text).unwrap();
        path
    };
    let (kernel, base) = (file("vmlinux", "kernel"), file("base.img", "base one"));
    let sources = |hashes| Sources {
        kernel: kernel.clone(),
        base_image: base.clone(),
        rootfs: Arc::new(
            Cache::open(
                dir.path().join("rootfs"),
                PoolConfig::UNUSED_AFTER,
                crate::state::Ownership::detached(),
            )
            .unwrap(),
        ),
        depends_on: Vec::new(),
        boot_args: String::new(),
        networked: false,
        memory: String::new(),
        runtime: String::new(),
        ready_port: 52,
        hashes,
    };
    let small = shape(1, 512);
    let first = sources(Hashes::load(&templates));
    let kept = first.hashes.file().unwrap();
    let before = first.inputs(small).unwrap();
    assert!(kept.exists());
    // The templates' directory holds it, and finding templates passes it
    // by.
    assert!(keep_fitting(&templates, &first).is_empty());
    assert!(kept.exists());

    fs::write(&kernel, "kernel two").unwrap();
    let next = sources(Hashes::load(&templates));
    assert!(next.hashes.knows(&base), "unchanged: not read again");
    assert!(!next.hashes.knows(&kernel), "changed since: forgotten");
    let after = next.inputs(small).unwrap();
    assert_eq!(after.files[1], before.files[1]);
    assert_ne!(after.files[0], before.files[0]);

    fs::write(&kept, "not a list").unwrap();
    let damaged = sources(Hashes::load(&templates));
    assert!(!damaged.hashes.knows(&base));
    assert_eq!(damaged.inputs(small).unwrap(), after);
}

#[test]
fn inputs_name_every_change() {
    let base = template(shape(1, 512)).inputs;
    let mut other = base.clone();
    other.boot_args = "quiet".into();
    assert_ne!(base.key(), other.key());
    let mut other = base.clone();
    other.ready_port = 53;
    assert_ne!(base.key(), other.key(), "another readiness contract");
    let mut other = base.clone();
    other.runtime = "Firecracker snapshot format v8.0.0 on a processor under Linux 6.18.1".into();
    assert_ne!(
        base.key(),
        other.key(),
        "saved under another runtime, as before the host's kernel changed"
    );
    assert_eq!(base.key(), base.clone().key());
    assert!(base.dir_name().starts_with("1x512-"));
    assert!(base.vm_name().len() <= 64);
}

/// A retired template leaves its name before its removal runs, so a
/// build of the same inputs published meanwhile survives the removal;
/// what an agent that stopped first left behind is removed at start.
#[tokio::test]
async fn retiring_never_removes_a_template_published_after_it() {
    let root = tempfile::tempdir().unwrap();
    let mut retired = template(shape(1, 512));
    retired.dir = root.path().join(retired.inputs.dir_name());
    fs::create_dir_all(&retired.dir).unwrap();
    fs::write(retired.dir.join("old"), "old").unwrap();
    let removal = remove(&retired);
    fs::create_dir_all(&retired.dir).unwrap();
    fs::write(retired.dir.join("new"), "new").unwrap();
    removal.await;
    assert!(retired.dir.join("new").exists(), "the new template stays");
    let names: Vec<_> = fs::read_dir(root.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(names, [retired.dir.file_name().unwrap()]);

    let left = remove(&retired);
    drop(left);
    let names: Vec<_> = fs::read_dir(root.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    assert!(
        names.len() == 1 && names[0].ends_with(BUILDING),
        "an interrupted removal leaves an unfinished name: {names:?}"
    );
}
