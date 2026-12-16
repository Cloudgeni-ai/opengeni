use super::*;

fn member(id: usize) -> Member {
    Member {
        name: id.to_string(),
        id: None,
        stopped: false,
        idle: true,
        leaving: false,
    }
}

#[tokio::test(start_paused = true)]
async fn burst_refills_slots_before_the_next_leader_tick_even_with_eight_bad_members() {
    for limit in [8, 16] {
        let (tx, rx) = watch::channel(Vec::new());
        let (results, mut events) = tokio::sync::mpsc::unbounded_channel();
        let task = tokio::spawn(drive(rx, limit, move |vm| {
            let results = results.clone();
            async move {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let id = vm.name.parse::<usize>().unwrap();
                results.send(id).unwrap();
                anyhow::ensure!(id >= 8, "not ready");
                Ok(())
            }
        }));
        let start = Instant::now();
        tx.send_replace((0..51).map(member).collect());
        let mut seen = HashSet::new();
        for _ in 0..51 {
            let id = tokio::time::timeout(Duration::from_secs(2), events.recv())
                .await
                .unwrap()
                .unwrap();
            assert!(seen.insert(id));
        }
        assert_eq!(
            start.elapsed().as_secs(),
            51_u64.div_ceil(u64::try_from(limit).unwrap())
        );
        drop(tx);
        task.await.unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn instant_failures_cannot_flood_the_provider() {
    let (tx, rx) = watch::channel(Vec::new());
    let (events, mut seen) = tokio::sync::mpsc::unbounded_channel();
    let task = tokio::spawn(drive(rx, 2, move |_| {
        events.send(Instant::now()).unwrap();
        async { anyhow::bail!("throttled") }
    }));
    tx.send_replace((0..5).map(member).collect());
    let start = Instant::now();
    for second in [0, 0, 1, 1, 2] {
        assert_eq!((seen.recv().await.unwrap() - start).as_secs(), second);
    }
    drop(tx);
    task.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn stale_members_leave_the_queue_and_retries_back_off_without_blocking_others() {
    let mut queue = Queue::default();
    queue.refresh(&[member(1), member(2), member(3)]);
    let first = queue.pending.pop_front().unwrap();
    queue.busy.insert(first.name.clone());
    queue.refresh(&[member(4), member(3), member(1)]);
    assert_eq!(queue.pending, [member(3), member(4)]);
    for seconds in [30, 60, 120, 240, 240] {
        queue.finish(first.name.clone(), Err(anyhow::anyhow!("throttled")));
        tokio::time::advance(Duration::from_secs(seconds - 1)).await;
        queue.refresh(&[first.clone(), member(5)]);
        assert_eq!(queue.pending, [member(5)]);
        tokio::time::advance(Duration::from_secs(1)).await;
        queue.refresh(&[first.clone(), member(5)]);
        assert_eq!(queue.pending, [member(5), first.clone()]);
        queue.pending.pop_back();
    }
}
