#![cfg(test)]

use soroban_sdk::BytesN;

use crate::fixture::{Fixture, DEPOSIT};
use crate::template_registry::TemplateStatus;
use streampay_contract::templates::StreamTemplate;
use streampay_types::StreamError;

const DAY: u64 = 24 * 60 * 60;

fn sample_template(f: &Fixture, id: u32, version: u32) -> StreamTemplate {
    StreamTemplate {
        id,
        version,
        token: f.token.clone(),
        duration: 10 * DAY,
        cancelable: true,
        use_oracle: false,
        min_deposit: DEPOSIT,
        max_deposit: DEPOSIT * 10,
        created_at: 0,
    }
}

#[test]
fn template_registry_lifecycle_blocks_new_instantiation_but_preserves_existing_streams() {
    let f = Fixture::setup();
    f.core
        .mock_all_auths()
        .approve_template(&f.governor, &1, &1, &sample_template(&f, 1, 1));
    f.core
        .mock_all_auths()
        .approve_template(&f.governor, &1, &2, &sample_template(&f, 1, 2));

    // Register v1 and instantiate a stream before deprecation.
    let reg = f
        .admin
        .mock_all_auths()
        .register_template(&f.governor, &1, &1);
    assert_eq!(reg.status, TemplateStatus::Active);

    let now = f.env.ledger().timestamp();
    let stream_id = f.core.mock_all_auths().instantiate_template(
        &1,
        &1,
        &f.sender,
        &f.recipient,
        &DEPOSIT,
        &(now + 10),
    );
    assert_eq!(f.core.get_stream_lineage(&stream_id).unwrap().version, 1);

    // Supersede v1 -> v2 with reason hash.
    let reason = BytesN::from_array(&f.env, &[0xAB; 32]);
    let sup =
        f.admin
            .mock_all_auths()
            .supersede_template(&f.governor, &1, &1, &2, &Some(reason.clone()));
    assert_eq!(sup.status, TemplateStatus::Superseded);
    assert_eq!(sup.superseded_by, Some(2));
    assert_eq!(sup.reason_hash, Some(reason));

    // New instantiation of superseded v1 is blocked.
    let res = f.core.mock_all_auths().try_instantiate_template(
        &1,
        &1,
        &f.sender,
        &f.recipient,
        &DEPOSIT,
        &(now + 20),
    );
    assert_eq!(res, Err(Ok(StreamError::TemplateValidationFailed)));

    // Existing stream's lineage is untouched and v2 remains instantiable.
    assert_eq!(f.core.get_stream_lineage(&stream_id).unwrap().version, 1);
    let stream_v2 = f.core.mock_all_auths().instantiate_template(
        &1,
        &2,
        &f.sender,
        &f.recipient,
        &DEPOSIT,
        &(now + 20),
    );
    assert_eq!(f.core.get_stream_lineage(&stream_v2).unwrap().version, 2);

    // Deprecate v2.
    let dep = f
        .admin
        .mock_all_auths()
        .deprecate_template(&f.governor, &1, &2, &None);
    assert_eq!(dep.status, TemplateStatus::Deprecated);
    assert!(f.core.is_template_deprecated(&1, &2));

    // Paginated discovery reads.
    let page1 = f.admin.list_templates(&0, &1);
    assert_eq!(page1.entries.len(), 1);
    assert_eq!(page1.entries.get(0).unwrap().version, 1);
    assert_eq!(page1.next_cursor, Some(1));

    let page2 = f.admin.list_templates(&1, &10);
    assert_eq!(page2.entries.len(), 1);
    assert_eq!(page2.entries.get(0).unwrap().version, 2);
    assert_eq!(page2.next_cursor, None);
}
