#![cfg(test)]

use soroban_sdk::{testutils::Ledger, token::StellarAssetClient, Vec};

use crate::fixture::{Fixture, DEPOSIT};
use crate::templates::{TemplateMigrationEntry, TemplateVersionMap};
use streampay_types::{StreamError, StreamTemplate};

const DAY: u64 = 24 * 60 * 60;

fn sample_template(f: &Fixture, id: u32, version: u32, duration: u64) -> StreamTemplate {
    StreamTemplate {
        id,
        version,
        token: f.token.clone(),
        duration,
        cancelable: true,
        use_oracle: false,
        min_deposit: DEPOSIT,
        max_deposit: DEPOSIT * 10,
        created_at: 0,
    }
}

#[test]
fn template_migration_preserves_lineage_version_gaps_and_post_upgrade_lifecycle() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();

    // Pre-upgrade approved templates across multiple ids.
    f.admin.mock_all_auths().approve_template(
        &f.governor,
        &1,
        &1,
        &sample_template(&f, 1, 1, 10 * DAY),
    );
    f.admin.mock_all_auths().approve_template(
        &f.governor,
        &2,
        &1,
        &sample_template(&f, 2, 1, 20 * DAY),
    );

    let stream_1 = f.admin.mock_all_auths().instantiate_template(
        &1,
        &1,
        &f.sender,
        &f.recipient,
        &DEPOSIT,
        &(now + 10),
    );
    let stream_2 = f.admin.mock_all_auths().instantiate_template(
        &2,
        &1,
        &f.sender,
        &f.recipient,
        &DEPOSIT,
        &(now + 10),
    );

    // Freeze during upgrade migration window: migrate_templates must still run.
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);

    // Include an explicit version gap (10, 1) and (10, 3) plus deprecated (20, 2).
    let entry_10_1 = TemplateMigrationEntry {
        map: TemplateVersionMap {
            old_id: 1,
            old_version: 1,
            new_id: 10,
            new_version: 1,
        },
        template: sample_template(&f, 10, 1, 10 * DAY),
        deprecated: false,
    };
    let entry_10_3 = TemplateMigrationEntry {
        map: TemplateVersionMap {
            old_id: 1,
            old_version: 3,
            new_id: 10,
            new_version: 3,
        },
        template: sample_template(&f, 10, 3, 15 * DAY),
        deprecated: false,
    };
    let entry_20_2 = TemplateMigrationEntry {
        map: TemplateVersionMap {
            old_id: 2,
            old_version: 1,
            new_id: 20,
            new_version: 2,
        },
        template: sample_template(&f, 20, 2, 20 * DAY),
        deprecated: true,
    };

    // Simulate interrupted migration: partial batch 1 migrates only entry_10_1 + stream_1.
    let mut partial_entries = Vec::new(&f.env);
    partial_entries.push_back(entry_10_1.clone());
    let mut partial_streams = Vec::new(&f.env);
    partial_streams.push_back(stream_1);

    let r1 =
        f.admin
            .mock_all_auths()
            .migrate_templates(&f.governor, &partial_entries, &partial_streams);
    assert_eq!(r1.templates_migrated, 1);
    assert_eq!(r1.templates_skipped, 0);
    assert_eq!(r1.lineage_migrated, 1);
    assert_eq!(r1.lineage_skipped, 0);

    // Resume with the full batch: already-migrated entries converge idempotently.
    let mut full_entries = Vec::new(&f.env);
    full_entries.push_back(entry_10_1);
    full_entries.push_back(entry_10_3);
    full_entries.push_back(entry_20_2);
    let mut full_streams = Vec::new(&f.env);
    full_streams.push_back(stream_1);
    full_streams.push_back(stream_2);

    let r2 = f
        .admin
        .mock_all_auths()
        .migrate_templates(&f.governor, &full_entries, &full_streams);
    assert_eq!(r2.templates_migrated, 2);
    assert_eq!(r2.templates_skipped, 1);
    assert_eq!(r2.lineage_migrated, 1);
    assert_eq!(r2.lineage_skipped, 1);

    // Re-running full batch a second time is a pure no-op.
    let r3 = f
        .admin
        .mock_all_auths()
        .migrate_templates(&f.governor, &full_entries, &full_streams);
    assert_eq!(r3.templates_migrated, 0);
    assert_eq!(r3.templates_skipped, 3);
    assert_eq!(r3.lineage_migrated, 0);
    assert_eq!(r3.lineage_skipped, 2);

    // Verify explicit mappings and lineage resolution.
    assert_eq!(f.admin.resolve_template_mapping(&1, &1), Some((10, 1)));
    assert_eq!(f.admin.resolve_template_mapping(&1, &3), Some((10, 3)));
    assert_eq!(f.admin.resolve_template_mapping(&2, &1), Some((20, 2)));
    assert_eq!(
        f.admin.get_stream_lineage(&stream_1).unwrap().template_id,
        10
    );
    assert_eq!(f.admin.get_stream_lineage(&stream_1).unwrap().version, 1);
    assert_eq!(
        f.admin.get_stream_lineage(&stream_2).unwrap().template_id,
        20
    );
    assert_eq!(f.admin.get_stream_lineage(&stream_2).unwrap().version, 2);
    assert!(f.admin.verify_template_lineage(&full_streams));

    // Unfreeze post-migration and top up sender for the post-upgrade instantiation.
    f.admin.mock_all_auths().set_frozen(&f.governor, &false);
    StellarAssetClient::new(&f.env, &f.token)
        .mock_all_auths()
        .mint(&f.sender, &DEPOSIT);

    // Post-migration instantiation from migrated version-gapped template (10, 3) succeeds.
    let stream_3 = f.admin.mock_all_auths().instantiate_template(
        &10,
        &3,
        &f.sender,
        &f.recipient,
        &DEPOSIT,
        &(now + 20),
    );
    assert_eq!(
        f.admin.get_stream_lineage(&stream_3).unwrap().template_id,
        10
    );
    assert_eq!(f.admin.get_stream_lineage(&stream_3).unwrap().version, 3);

    // Deprecated migrated template (20, 2) blocks new instantiation.
    let dep_res = f.admin.mock_all_auths().try_instantiate_template(
        &20,
        &2,
        &f.sender,
        &f.recipient,
        &DEPOSIT,
        &(now + 20),
    );
    assert_eq!(dep_res, Err(Ok(StreamError::TemplateValidationFailed)));

    // Advance ledger time: withdraw from pre-upgrade stream_1 and cancel pre-upgrade stream_2 succeed.
    f.env.ledger().set_timestamp(now + 5 * DAY);
    let withdrawn = f.core.mock_all_auths().withdraw_max(&stream_1);
    assert!(withdrawn > 0);
    f.core.mock_all_auths().cancel_stream(&f.sender, &stream_2);
}

#[test]
fn template_migration_never_overwrites_approved_templates_or_remaps_conflicting_ids() {
    let f = Fixture::setup();

    // Template (30, 1) is approved during the migration window with 30-day duration.
    f.admin.mock_all_auths().approve_template(
        &f.governor,
        &30,
        &1,
        &sample_template(&f, 30, 1, 30 * DAY),
    );

    let mut entries = Vec::new(&f.env);
    entries.push_back(TemplateMigrationEntry {
        map: TemplateVersionMap {
            old_id: 3,
            old_version: 1,
            new_id: 30,
            new_version: 1,
        },
        template: sample_template(&f, 30, 1, 10 * DAY),
        deprecated: false,
    });

    // Different payload at target is rejected, never silently mapped.
    let summary =
        f.admin
            .mock_all_auths()
            .try_migrate_templates(&f.governor, &entries, &Vec::new(&f.env));
    assert_eq!(summary, Err(Ok(StreamError::TemplateVersionMismatch)));

    // Original approved 30-day template is intact, never overwritten.
    let stored = f.admin.get_template(&30, &1).unwrap();
    assert_eq!(stored.duration, 30 * DAY);

    // Matching payload migrates, then conflicting remap is rejected.
    let mut matching = Vec::new(&f.env);
    matching.push_back(TemplateMigrationEntry {
        map: TemplateVersionMap {
            old_id: 3,
            old_version: 1,
            new_id: 30,
            new_version: 1,
        },
        template: sample_template(&f, 30, 1, 30 * DAY),
        deprecated: false,
    });
    assert_eq!(
        f.admin
            .mock_all_auths()
            .migrate_templates(&f.governor, &matching, &Vec::new(&f.env))
            .templates_skipped,
        1
    );
    let mut conflicting = Vec::new(&f.env);
    conflicting.push_back(TemplateMigrationEntry {
        map: TemplateVersionMap {
            old_id: 3,
            old_version: 1,
            new_id: 30,
            new_version: 2,
        },
        template: sample_template(&f, 30, 2, 10 * DAY),
        deprecated: false,
    });
    let err = f.admin.mock_all_auths().try_migrate_templates(
        &f.governor,
        &conflicting,
        &Vec::new(&f.env),
    );
    assert_eq!(err, Err(Ok(StreamError::TemplateVersionMismatch)));
}
