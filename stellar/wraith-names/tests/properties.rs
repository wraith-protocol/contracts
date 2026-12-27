use proptest::prelude::*;
use proptest::test_runner::TestRunner;
use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
use soroban_sdk::testutils::{Address as _, EnvTestConfig, Events, Ledger as _};
use soroban_sdk::{Address, Bytes, BytesN, Env, String, Vec as SorobanVec};
use std::panic::{self, AssertUnwindSafe};
use wraith_names::{
    DataKey, NameEntry, NamesError, WraithNamesContract, WraithNamesContractClient,
};

fn cases() -> u32 {
    std::env::var("WRAITH_PROPTEST_CASES")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(1024)
}

fn stateful_cases() -> u32 {
    if let Some(explicit) = std::env::var("WRAITH_STATEFUL_PROPTEST_CASES")
        .ok()
        .and_then(|value| value.parse().ok())
    {
        return explicit;
    }
    let base = cases();
    if base > 1024 {
        (base / 8).max(256)
    } else {
        256
    }
}

fn bytes(env: &Env, data: &[u8]) -> Bytes {
    Bytes::from_slice(env, data)
}

fn env() -> Env {
    Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    })
}

fn name(env: &Env, value: &str) -> String {
    String::from_str(env, value)
}

fn valid_name_strategy() -> impl Strategy<Value = std::string::String> {
    "[a-z0-9]{3,32}"
}

fn invalid_name_strategy() -> impl Strategy<Value = std::string::String> {
    prop_oneof![
        "[a-z0-9]{0,2}",
        "[a-z0-9]{33,40}",
        "[A-Z][a-z0-9]{2,10}",
        "[a-z0-9]{1,8}[-_][a-z0-9]{1,8}",
    ]
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), .. ProptestConfig::default() })]
    #[test]
    fn register_then_resolve_round_trips_valid_names(name_value in valid_name_strategy(), meta in any::<[u8; 64]>()) {
        let env = env();
        env.mock_all_auths();
        let contract_id = env.register(WraithNamesContract, ());
        let client = WraithNamesContractClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let name = name(&env, &name_value);
        let meta = bytes(&env, &meta);

        client.register(&owner, &name, &meta);

        prop_assert_eq!(client.resolve(&name), meta);
    }

    #[test]
    fn name_of_round_trips_the_registered_name(name_value in valid_name_strategy(), meta in any::<[u8; 64]>()) {
        let env = env();
        env.mock_all_auths();
        let contract_id = env.register(WraithNamesContract, ());
        let client = WraithNamesContractClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let name = name(&env, &name_value);
        let meta = bytes(&env, &meta);

        client.register(&owner, &name, &meta);

        prop_assert_eq!(client.name_of(&meta), name);
    }

    #[test]
    fn update_replaces_meta_address_for_owner(name_value in valid_name_strategy(), first in any::<[u8; 64]>(), second in any::<[u8; 64]>()) {
        let env = env();
        env.mock_all_auths();
        let contract_id = env.register(WraithNamesContract, ());
        let client = WraithNamesContractClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let name = name(&env, &name_value);
        let first = bytes(&env, &first);
        let second = bytes(&env, &second);

        client.register(&owner, &name, &first);
        client.update(&owner, &name, &second);

        prop_assert_eq!(client.resolve(&name), second);
        prop_assert_eq!(client.try_name_of(&first), Err(Ok(NamesError::NameNotFound)));
    }

    #[test]
    fn invalid_names_are_rejected(name_value in invalid_name_strategy(), meta in any::<[u8; 64]>()) {
        let env = env();
        env.mock_all_auths();
        let contract_id = env.register(WraithNamesContract, ());
        let client = WraithNamesContractClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let name = name(&env, &name_value);
        let meta = bytes(&env, &meta);

        let result = client.try_register(&owner, &name, &meta);

        prop_assert!(result.is_err());
    }

    #[test]
    fn non_64_byte_meta_addresses_are_rejected(name_value in valid_name_strategy(), data in prop::collection::vec(any::<u8>(), 0..96)) {
        prop_assume!(data.len() != 64);

        let env = env();
        env.mock_all_auths();
        let contract_id = env.register(WraithNamesContract, ());
        let client = WraithNamesContractClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let name = name(&env, &name_value);

        let result = client.try_register(&owner, &name, &bytes(&env, &data));

        prop_assert_eq!(result, Err(Ok(NamesError::InvalidMetaAddress)));
    }

    #[test]
    fn release_removes_forward_and_reverse_lookup(name_value in valid_name_strategy(), meta in any::<[u8; 64]>()) {
        let env = env();
        env.mock_all_auths();
        let contract_id = env.register(WraithNamesContract, ());
        let client = WraithNamesContractClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let name = name(&env, &name_value);
        let meta = bytes(&env, &meta);

        client.register(&owner, &name, &meta);
        client.release(&owner, &name);

        prop_assert_eq!(client.try_resolve(&name), Err(Ok(NamesError::NameNotFound)));
        prop_assert_eq!(client.try_name_of(&meta), Err(Ok(NamesError::NameNotFound)));
    }

    #[test]
    fn successful_register_emits_domain_and_metric_events(name_value in valid_name_strategy(), meta in any::<[u8; 64]>()) {
        let env = env();
        env.mock_all_auths();
        let contract_id = env.register(WraithNamesContract, ());
        let client = WraithNamesContractClient::new(&env, &contract_id);
        let owner = Address::generate(&env);
        let name = name(&env, &name_value);
        let meta = bytes(&env, &meta);

        client.register(&owner, &name, &meta);

        // One `register` domain event followed by one wraith-metrics event.
        prop_assert_eq!(env.events().all().len(), 2);
    }
}

#[test]
fn default_property_case_count_is_at_least_1024() {
    assert!(cases() >= 1024);
}

// ---------------------------------------------------------------------------
// Stateful Subdomain Ownership, Transfer, Release, and Expiry Properties (#306)
// ---------------------------------------------------------------------------

const NUM_ACTORS: usize = 4;
const PARENTS: [&str; 2] = ["alice", "carol"];
const CHILD_LABELS: [&str; 3] = ["pay", "app", "doc"];

const MIN_PERSISTENT_TTL: u32 = 100;
const TTL_THRESHOLD: u32 = 17_280;
const TTL_EXTEND_TO: u32 = 518_400;
const MAX_ENTRY_TTL: u32 = 2_000_000;

fn sha256_bytes(env: &Env, data: &[u8]) -> BytesN<32> {
    let b = Bytes::from_slice(env, data);
    BytesN::from_array(env, &env.crypto().sha256(&b).to_array())
}

fn name_hash(env: &Env, value: &str) -> BytesN<32> {
    sha256_bytes(env, value.as_bytes())
}

fn dotted_name(parent_idx: usize, child_idx: usize) -> std::string::String {
    format!("{}.{}", CHILD_LABELS[child_idx], PARENTS[parent_idx])
}

fn next_unique_meta(counter: &mut u64) -> [u8; 64] {
    *counter += 1;
    let id = *counter;
    let mut out = [(id & 0xff) as u8; 64];
    out[0..8].copy_from_slice(&id.to_be_bytes());
    out
}

fn setup_stateful_env() -> (
    Env,
    Address,
    WraithNamesContractClient<'static>,
    [Address; NUM_ACTORS],
) {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.sequence_number = 1_000;
        li.min_persistent_entry_ttl = MIN_PERSISTENT_TTL;
        li.min_temp_entry_ttl = 16;
        li.max_entry_ttl = MAX_ENTRY_TTL;
    });
    let contract_id = env.register(WraithNamesContract, ());
    let client = WraithNamesContractClient::new(&env, &contract_id);
    client.init(&Address::generate(&env));
    pin_instance(&env, &contract_id);
    let actors = [
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    ];
    (env, contract_id, client, actors)
}

fn pin_instance(env: &Env, contract_id: &Address) {
    env.as_contract(contract_id, || {
        env.storage().instance().extend_ttl(1_500_000, 1_500_000);
    });
}

fn advance_ledger(env: &Env, contract_id: &Address, delta: u32) {
    pin_instance(env, contract_id);
    env.ledger().with_mut(|li| {
        li.sequence_number += delta;
    });
}

fn persistent_ttl(env: &Env, contract_id: &Address, key: &DataKey) -> u32 {
    env.as_contract(contract_id, || env.storage().persistent().get_ttl(key))
}

fn transfer_parent_in_place(env: &Env, contract_id: &Address, parent: &str, new_owner: &Address) {
    env.as_contract(contract_id, || {
        let key = DataKey::Name(name_hash(env, parent));
        let mut entry: NameEntry = env
            .storage()
            .persistent()
            .get(&key)
            .expect("live parent must exist for in-place transfer");
        entry.owner = new_owner.clone();
        env.storage().persistent().set(&key, &entry);
    });
}

/// Last live ledger of an entry the contract has just written at `seq`: `extend_ttl` renews
/// a new entry, or one with at most `TTL_THRESHOLD` ledgers left, and otherwise leaves the
/// existing lifetime (`prev`) as it was.
fn live_until_after_write(prev: Option<u32>, seq: u32) -> u32 {
    match prev {
        Some(until) if until.saturating_sub(seq) > TTL_THRESHOLD => until,
        _ => seq + TTL_EXTEND_TO,
    }
}

#[derive(Clone, Debug)]
struct LiveParent {
    owner: usize,
    meta: [u8; 64],
    live_until: u32,
    reverse_live_until: u32,
}

#[derive(Clone, Debug)]
struct LiveChild {
    meta: [u8; 64],
    era: u64,
    live_until: u32,
    reverse_live_until: u32,
}

#[derive(Clone, Debug)]
struct DeadChildSlot {
    name_live_until: u32,
    reverse_live_until: u32,
}

#[derive(Default, Clone, Debug)]
struct RegistryModel {
    parents: [Option<LiveParent>; 2],
    parent_eras: [Option<u64>; 2],
    parent_era_live_until: [Option<u32>; 2],
    children: [[Option<LiveChild>; 3]; 2],
    dead_children: [[Option<DeadChildSlot>; 3]; 2],
    retired_metas: Vec<[u8; 64]>,
    meta_counter: u64,
}

impl RegistryModel {
    fn is_parent_live(&self, p: usize, seq: u32) -> bool {
        self.parents[p]
            .as_ref()
            .is_some_and(|parent| seq <= parent.live_until)
    }

    fn is_era_live(&self, p: usize, seq: u32) -> bool {
        match self.parent_era_live_until[p] {
            Some(until) => seq <= until,
            None => true,
        }
    }

    fn is_child_live(&self, p: usize, c: usize, seq: u32) -> bool {
        let Some(child) = &self.children[p][c] else {
            return false;
        };
        let Some(current_era) = self.parent_eras[p] else {
            return false;
        };
        self.is_parent_live(p, seq)
            && self.is_era_live(p, seq)
            && child.era == current_era
            && seq <= child.live_until
    }

    fn any_archived_for_child(&self, p: usize, c: usize, seq: u32) -> bool {
        if let Some(ref child) = self.children[p][c] {
            if seq > child.live_until {
                return true;
            }
        }
        if let Some(ref parent) = self.parents[p] {
            if seq > parent.live_until {
                return true;
            }
        }
        if let Some(until) = self.parent_era_live_until[p] {
            if seq > until {
                return true;
            }
        }
        false
    }

    fn any_archived_for_child_register(&self, p: usize, c: usize, seq: u32) -> bool {
        if let Some(ref slot) = self.dead_children[p][c] {
            if seq > slot.name_live_until || seq > slot.reverse_live_until {
                return true;
            }
        }
        self.any_archived_for_child(p, c, seq)
    }

    fn retire_live_children_of(&mut self, p: usize) {
        for c in 0..CHILD_LABELS.len() {
            if let Some(child) = self.children[p][c].take() {
                self.retired_metas.push(child.meta);
                self.dead_children[p][c] = Some(DeadChildSlot {
                    name_live_until: child.live_until,
                    reverse_live_until: child.reverse_live_until,
                });
            }
        }
    }

    fn new_meta(&mut self) -> [u8; 64] {
        next_unique_meta(&mut self.meta_counter)
    }
}

#[derive(Clone, Debug)]
enum SubdomainOp {
    RegisterParent {
        actor: usize,
        parent: usize,
    },
    RegisterChild {
        actor: usize,
        parent: usize,
        child: usize,
        via_helper: bool,
    },
    BulkRegisterChildren {
        actor: usize,
        parent: usize,
        include_parent: bool,
        second_child: bool,
    },
    UpdateChild {
        actor: usize,
        parent: usize,
        child: usize,
    },
    ReleaseChild {
        actor: usize,
        parent: usize,
        child: usize,
    },
    ReleaseParent {
        actor: usize,
        parent: usize,
    },
    TransferParentInPlace {
        parent: usize,
        new_owner: usize,
    },
    ExtendChildTtl {
        parent: usize,
        child: usize,
        extend_to: u32,
        via_bulk: bool,
    },
    ExtendParentTtl {
        parent: usize,
        extend_to: u32,
    },
    ResolveChild {
        parent: usize,
        child: usize,
    },
    ReverseLookupChild {
        parent: usize,
        child: usize,
    },
    AdvanceWithinWindow {
        delta: u32,
    },
}

fn subdomain_op_strategy() -> impl Strategy<Value = SubdomainOp> {
    prop_oneof![
        (0..NUM_ACTORS, 0..PARENTS.len())
            .prop_map(|(actor, parent)| SubdomainOp::RegisterParent { actor, parent }),
        (
            0..NUM_ACTORS,
            0..PARENTS.len(),
            0..CHILD_LABELS.len(),
            any::<bool>()
        )
            .prop_map(
                |(actor, parent, child, via_helper)| SubdomainOp::RegisterChild {
                    actor,
                    parent,
                    child,
                    via_helper,
                }
            ),
        (
            0..NUM_ACTORS,
            0..PARENTS.len(),
            any::<bool>(),
            any::<bool>()
        )
            .prop_map(|(actor, parent, include_parent, second_child)| {
                SubdomainOp::BulkRegisterChildren {
                    actor,
                    parent,
                    include_parent,
                    second_child,
                }
            }),
        (0..NUM_ACTORS, 0..PARENTS.len(), 0..CHILD_LABELS.len()).prop_map(
            |(actor, parent, child)| SubdomainOp::UpdateChild {
                actor,
                parent,
                child,
            }
        ),
        (0..NUM_ACTORS, 0..PARENTS.len(), 0..CHILD_LABELS.len()).prop_map(
            |(actor, parent, child)| SubdomainOp::ReleaseChild {
                actor,
                parent,
                child,
            }
        ),
        (0..NUM_ACTORS, 0..PARENTS.len())
            .prop_map(|(actor, parent)| SubdomainOp::ReleaseParent { actor, parent }),
        (0..PARENTS.len(), 0..NUM_ACTORS).prop_map(|(parent, new_owner)| {
            SubdomainOp::TransferParentInPlace { parent, new_owner }
        }),
        (
            0..PARENTS.len(),
            0..CHILD_LABELS.len(),
            0u32..=25_000,
            any::<bool>()
        )
            .prop_map(
                |(parent, child, extend_to, via_bulk)| SubdomainOp::ExtendChildTtl {
                    parent,
                    child,
                    extend_to,
                    via_bulk,
                }
            ),
        (0..PARENTS.len(), 0u32..=25_000)
            .prop_map(|(parent, extend_to)| SubdomainOp::ExtendParentTtl { parent, extend_to }),
        (0..PARENTS.len(), 0..CHILD_LABELS.len())
            .prop_map(|(parent, child)| SubdomainOp::ResolveChild { parent, child }),
        (0..PARENTS.len(), 0..CHILD_LABELS.len())
            .prop_map(|(parent, child)| SubdomainOp::ReverseLookupChild { parent, child }),
        (1u32..=12_000).prop_map(|delta| SubdomainOp::AdvanceWithinWindow { delta }),
    ]
}

fn check_stateful_invariants(
    env: &Env,
    client: &WraithNamesContractClient<'_>,
    actors: &[Address; NUM_ACTORS],
    model: &mut RegistryModel,
) -> Result<(), TestCaseError> {
    let seq = env.ledger().sequence();

    // 1. Resolution & reverse lookup match model lifetime rules exactly.
    for p in 0..PARENTS.len() {
        let parent_name = String::from_str(env, PARENTS[p]);
        match &model.parents[p] {
            Some(parent_state) => {
                let expected = bytes(env, &parent_state.meta);
                prop_assert_eq!(client.try_resolve(&parent_name), Ok(Ok(expected.clone())));
                prop_assert_eq!(client.try_name_of(&expected), Ok(Ok(parent_name.clone())));
                if let Some(p_mut) = model.parents[p].as_mut() {
                    if p_mut.live_until.saturating_sub(seq) <= TTL_THRESHOLD {
                        p_mut.live_until = p_mut.live_until.max(seq + TTL_EXTEND_TO);
                    }
                    if p_mut.reverse_live_until.saturating_sub(seq) <= TTL_THRESHOLD {
                        p_mut.reverse_live_until =
                            p_mut.reverse_live_until.max(seq + TTL_EXTEND_TO);
                    }
                }
            }
            None => {
                prop_assert_eq!(
                    client.try_resolve(&parent_name),
                    Err(Ok(NamesError::NameNotFound))
                );
            }
        }

        for c in 0..CHILD_LABELS.len() {
            let sub_str = dotted_name(p, c);
            let sub = String::from_str(env, &sub_str);
            if model.is_child_live(p, c, seq) {
                let expected_meta = model.children[p][c].as_ref().unwrap().meta;
                let expected = bytes(env, &expected_meta);
                prop_assert_eq!(client.try_resolve(&sub), Ok(Ok(expected.clone())));
                prop_assert_eq!(client.try_name_of(&expected), Ok(Ok(sub.clone())));
                if let Some(c_mut) = model.children[p][c].as_mut() {
                    if c_mut.live_until.saturating_sub(seq) <= TTL_THRESHOLD {
                        c_mut.live_until = c_mut.live_until.max(seq + TTL_EXTEND_TO);
                    }
                    if c_mut.reverse_live_until.saturating_sub(seq) <= TTL_THRESHOLD {
                        c_mut.reverse_live_until =
                            c_mut.reverse_live_until.max(seq + TTL_EXTEND_TO);
                    }
                }
                if let Some(p_mut) = model.parents[p].as_mut() {
                    if p_mut.live_until.saturating_sub(seq) <= TTL_THRESHOLD {
                        p_mut.live_until = p_mut.live_until.max(seq + TTL_EXTEND_TO);
                    }
                }
                if let Some(era_until) = model.parent_era_live_until[p].as_mut() {
                    if era_until.saturating_sub(seq) <= TTL_THRESHOLD {
                        *era_until = (*era_until).max(seq + TTL_EXTEND_TO);
                    }
                }
            } else {
                prop_assert_eq!(client.try_resolve(&sub), Err(Ok(NamesError::NameNotFound)));
            }
        }
    }

    // 2. Retired / overwritten / released meta-addresses never reverse-resolve.
    for retired in &model.retired_metas {
        prop_assert_eq!(
            client.try_name_of(&bytes(env, retired)),
            Err(Ok(NamesError::NameNotFound))
        );
    }

    // 3. Unauthorized accounts never create, update, or release a child.
    let probe_meta = bytes(env, &model.new_meta());
    for p in 0..PARENTS.len() {
        let parent_name = String::from_str(env, PARENTS[p]);
        let current_owner = model.parents[p].as_ref().map(|st| st.owner);
        for actor_idx in 0..NUM_ACTORS {
            if Some(actor_idx) == current_owner {
                continue;
            }
            let actor = &actors[actor_idx];
            let expected_create_err = if current_owner.is_some() {
                NamesError::NotOwner
            } else {
                NamesError::ParentNotFound
            };

            let label = String::from_str(env, CHILD_LABELS[0]);
            let sub = String::from_str(env, &dotted_name(p, 0));
            let res_helper =
                client.try_register_subdomain(actor, &parent_name, &label, &probe_meta);
            let expected_res = if model.is_child_live(p, 0, seq) {
                NamesError::NameTaken
            } else {
                expected_create_err
            };
            prop_assert_eq!(res_helper, Err(Ok(expected_res)));
            prop_assert_eq!(
                client.try_register(actor, &sub, &probe_meta),
                Err(Ok(expected_res))
            );

            for c in 0..CHILD_LABELS.len() {
                let target = String::from_str(env, &dotted_name(p, c));
                let expected_mut_err = if model.is_child_live(p, c, seq) {
                    NamesError::NotOwner
                } else {
                    NamesError::NameNotFound
                };
                prop_assert_eq!(
                    client.try_update(actor, &target, &probe_meta),
                    Err(Ok(expected_mut_err))
                );
                prop_assert_eq!(
                    client.try_release(actor, &target),
                    Err(Ok(expected_mut_err))
                );
            }
        }
    }

    Ok(())
}

fn apply_subdomain_op(
    env: &Env,
    contract_id: &Address,
    client: &WraithNamesContractClient<'_>,
    actors: &[Address; NUM_ACTORS],
    model: &mut RegistryModel,
    op: SubdomainOp,
) -> Result<(), TestCaseError> {
    let seq = env.ledger().sequence();

    match op {
        SubdomainOp::RegisterParent { actor, parent } => {
            let p_str = PARENTS[parent];
            let p_name = String::from_str(env, p_str);
            let meta_arr = model.new_meta();
            let meta = bytes(env, &meta_arr);
            let res = client.try_register(&actors[actor], &p_name, &meta);

            if model.parents[parent].is_some() {
                prop_assert_eq!(res, Err(Ok(NamesError::NameTaken)));
            } else {
                prop_assert_eq!(res, Ok(Ok(())));
                model.parents[parent] = Some(LiveParent {
                    owner: actor,
                    meta: meta_arr,
                    live_until: seq + TTL_EXTEND_TO,
                    reverse_live_until: seq + TTL_EXTEND_TO,
                });
            }
        }

        SubdomainOp::RegisterChild {
            actor,
            parent,
            child,
            via_helper,
        } => {
            let parent_name = String::from_str(env, PARENTS[parent]);
            let label = String::from_str(env, CHILD_LABELS[child]);
            let sub_str = dotted_name(parent, child);
            let sub = String::from_str(env, &sub_str);
            let meta_arr = model.new_meta();
            let meta = bytes(env, &meta_arr);

            let res = if via_helper {
                client.try_register_subdomain(&actors[actor], &parent_name, &label, &meta)
            } else {
                client.try_register(&actors[actor], &sub, &meta)
            };

            if model.is_child_live(parent, child, seq) {
                prop_assert_eq!(res, Err(Ok(NamesError::NameTaken)));
            } else {
                match &model.parents[parent] {
                    None => {
                        prop_assert_eq!(res, Err(Ok(NamesError::ParentNotFound)));
                    }
                    Some(p_state) if p_state.owner != actor => {
                        prop_assert_eq!(res, Err(Ok(NamesError::NotOwner)));
                    }
                    Some(_) => {
                        prop_assert_eq!(res, Ok(Ok(())));
                        let era = match model.parent_eras[parent] {
                            Some(e) => e,
                            None => {
                                model.parent_eras[parent] = Some(0);
                                model.parent_era_live_until[parent] = Some(seq + TTL_EXTEND_TO);
                                0
                            }
                        };
                        let replaced = model.dead_children[parent][child].take();
                        model.children[parent][child] = Some(LiveChild {
                            meta: meta_arr,
                            era,
                            live_until: live_until_after_write(
                                replaced.map(|slot| slot.name_live_until),
                                seq,
                            ),
                            reverse_live_until: seq + TTL_EXTEND_TO,
                        });
                    }
                }
            }
        }

        SubdomainOp::BulkRegisterChildren {
            actor,
            parent,
            include_parent,
            second_child,
        } => {
            let mut names = SorobanVec::new(env);
            let mut metas = SorobanVec::new(env);
            let mut planned_parent_meta = None;
            let mut planned_child_metas = Vec::new();

            if include_parent {
                let m = model.new_meta();
                names.push_back(String::from_str(env, PARENTS[parent]));
                metas.push_back(bytes(env, &m));
                planned_parent_meta = Some(m);
            }

            let c0_meta = model.new_meta();
            names.push_back(String::from_str(env, &dotted_name(parent, 0)));
            metas.push_back(bytes(env, &c0_meta));
            planned_child_metas.push((0usize, c0_meta));

            if second_child {
                let c1_meta = model.new_meta();
                names.push_back(String::from_str(env, &dotted_name(parent, 1)));
                metas.push_back(bytes(env, &c1_meta));
                planned_child_metas.push((1usize, c1_meta));
            }

            let res = client.try_bulk_register(&actors[actor], &names, &metas);

            let parent_taken = include_parent && model.parents[parent].is_some();
            let child0_taken = model.is_child_live(parent, 0, seq);
            let child1_taken = second_child && model.is_child_live(parent, 1, seq);

            if parent_taken || child0_taken || child1_taken {
                prop_assert_eq!(res, Err(Ok(NamesError::NameTaken)));
            } else if !include_parent && model.parents[parent].is_none() {
                prop_assert_eq!(res, Err(Ok(NamesError::ParentNotFound)));
            } else if !include_parent && model.parents[parent].as_ref().unwrap().owner != actor {
                prop_assert_eq!(res, Err(Ok(NamesError::NotOwner)));
            } else {
                prop_assert_eq!(res, Ok(Ok(())));
                if let Some(p_meta) = planned_parent_meta {
                    model.parents[parent] = Some(LiveParent {
                        owner: actor,
                        meta: p_meta,
                        live_until: seq + TTL_EXTEND_TO,
                        reverse_live_until: seq + TTL_EXTEND_TO,
                    });
                }
                let era = match model.parent_eras[parent] {
                    Some(e) => e,
                    None => {
                        model.parent_eras[parent] = Some(0);
                        model.parent_era_live_until[parent] = Some(seq + TTL_EXTEND_TO);
                        0
                    }
                };
                for (c_idx, c_meta) in planned_child_metas {
                    let replaced = model.dead_children[parent][c_idx].take();
                    model.children[parent][c_idx] = Some(LiveChild {
                        meta: c_meta,
                        era,
                        live_until: live_until_after_write(
                            replaced.map(|slot| slot.name_live_until),
                            seq,
                        ),
                        reverse_live_until: seq + TTL_EXTEND_TO,
                    });
                }
            }
        }

        SubdomainOp::UpdateChild {
            actor,
            parent,
            child,
        } => {
            let sub = String::from_str(env, &dotted_name(parent, child));
            let new_meta_arr = model.new_meta();
            let new_meta = bytes(env, &new_meta_arr);
            let res = client.try_update(&actors[actor], &sub, &new_meta);

            if !model.is_child_live(parent, child, seq) {
                prop_assert_eq!(res, Err(Ok(NamesError::NameNotFound)));
            } else if model.parents[parent].as_ref().unwrap().owner != actor {
                prop_assert_eq!(res, Err(Ok(NamesError::NotOwner)));
            } else {
                prop_assert_eq!(res, Ok(Ok(())));
                let c_state = model.children[parent][child].as_mut().unwrap();
                let old_meta = c_state.meta;
                c_state.meta = new_meta_arr;
                c_state.live_until = live_until_after_write(Some(c_state.live_until), seq);
                c_state.reverse_live_until = seq + TTL_EXTEND_TO;
                model.retired_metas.push(old_meta);
            }
        }

        SubdomainOp::ReleaseChild {
            actor,
            parent,
            child,
        } => {
            let sub = String::from_str(env, &dotted_name(parent, child));
            let res = client.try_release(&actors[actor], &sub);

            if !model.is_child_live(parent, child, seq) {
                prop_assert_eq!(res, Err(Ok(NamesError::NameNotFound)));
            } else if model.parents[parent].as_ref().unwrap().owner != actor {
                prop_assert_eq!(res, Err(Ok(NamesError::NotOwner)));
            } else {
                prop_assert_eq!(res, Ok(Ok(())));
                let old = model.children[parent][child].take().unwrap();
                model.retired_metas.push(old.meta);
            }
        }

        SubdomainOp::ReleaseParent { actor, parent } => {
            let parent_name = String::from_str(env, PARENTS[parent]);
            let res = client.try_release(&actors[actor], &parent_name);

            match &model.parents[parent] {
                None => {
                    prop_assert_eq!(res, Err(Ok(NamesError::NameNotFound)));
                }
                Some(p_state) if p_state.owner != actor => {
                    prop_assert_eq!(res, Err(Ok(NamesError::NotOwner)));
                }
                Some(_) => {
                    prop_assert_eq!(res, Ok(Ok(())));
                    let old_p = model.parents[parent].take().unwrap();
                    model.retired_metas.push(old_p.meta);
                    model.retire_live_children_of(parent);
                    if let Some(era) = model.parent_eras[parent] {
                        model.parent_eras[parent] = Some(era + 1);
                        model.parent_era_live_until[parent] = Some(live_until_after_write(
                            model.parent_era_live_until[parent],
                            seq,
                        ));
                    }
                }
            }
        }

        SubdomainOp::TransferParentInPlace { parent, new_owner } => {
            if let Some(p_state) = model.parents[parent].as_mut() {
                if p_state.live_until.saturating_sub(seq) > MIN_PERSISTENT_TTL {
                    transfer_parent_in_place(env, contract_id, PARENTS[parent], &actors[new_owner]);
                    p_state.owner = new_owner;
                }
            }
        }

        SubdomainOp::ExtendChildTtl {
            parent,
            child,
            extend_to,
            via_bulk,
        } => {
            let sub = String::from_str(env, &dotted_name(parent, child));
            let res = if via_bulk {
                let mut vec = SorobanVec::new(env);
                vec.push_back(sub);
                client.try_bulk_renew(&vec, &extend_to)
            } else {
                client.try_extend_name_ttl(&sub, &extend_to)
            };

            if extend_to == 0 {
                prop_assert_eq!(res, Err(Ok(NamesError::InvalidExtendLedger)));
            } else if !model.is_child_live(parent, child, seq) {
                prop_assert_eq!(res, Err(Ok(NamesError::NameNotFound)));
            } else {
                prop_assert_eq!(res, Ok(Ok(())));
                let target = seq + extend_to;
                let c_state = model.children[parent][child].as_mut().unwrap();
                c_state.live_until = c_state.live_until.max(target);
                c_state.reverse_live_until = c_state.reverse_live_until.max(target);
                let p_state = model.parents[parent].as_mut().unwrap();
                p_state.live_until = p_state.live_until.max(target);
                p_state.reverse_live_until = p_state.reverse_live_until.max(target);
                if let Some(era_until) = model.parent_era_live_until[parent].as_mut() {
                    *era_until = (*era_until).max(target);
                }
            }
        }

        SubdomainOp::ExtendParentTtl { parent, extend_to } => {
            let p_name = String::from_str(env, PARENTS[parent]);
            let res = client.try_extend_name_ttl(&p_name, &extend_to);

            if extend_to == 0 {
                prop_assert_eq!(res, Err(Ok(NamesError::InvalidExtendLedger)));
            } else if !model.is_parent_live(parent, seq) {
                prop_assert_eq!(res, Err(Ok(NamesError::NameNotFound)));
            } else {
                prop_assert_eq!(res, Ok(Ok(())));
                let target = seq + extend_to;
                let p_state = model.parents[parent].as_mut().unwrap();
                p_state.live_until = p_state.live_until.max(target);
                p_state.reverse_live_until = p_state.reverse_live_until.max(target);
            }
        }

        SubdomainOp::ResolveChild { parent, child } => {
            let sub = String::from_str(env, &dotted_name(parent, child));
            let res = client.try_resolve(&sub);
            if model.is_child_live(parent, child, seq) {
                let expected = bytes(env, &model.children[parent][child].as_ref().unwrap().meta);
                prop_assert_eq!(res, Ok(Ok(expected)));
                let c_state = model.children[parent][child].as_mut().unwrap();
                if c_state.live_until.saturating_sub(seq) <= TTL_THRESHOLD {
                    c_state.live_until = c_state.live_until.max(seq + TTL_EXTEND_TO);
                }
                let p_state = model.parents[parent].as_mut().unwrap();
                if p_state.live_until.saturating_sub(seq) <= TTL_THRESHOLD {
                    p_state.live_until = p_state.live_until.max(seq + TTL_EXTEND_TO);
                }
                if let Some(era_until) = model.parent_era_live_until[parent].as_mut() {
                    if era_until.saturating_sub(seq) <= TTL_THRESHOLD {
                        *era_until = (*era_until).max(seq + TTL_EXTEND_TO);
                    }
                }
            } else {
                prop_assert_eq!(res, Err(Ok(NamesError::NameNotFound)));
            }
        }

        SubdomainOp::ReverseLookupChild { parent, child } => {
            if let Some(c_state) = model.children[parent][child].as_mut() {
                let meta = bytes(env, &c_state.meta);
                let res = client.try_name_of(&meta);
                let expected_name = String::from_str(env, &dotted_name(parent, child));
                prop_assert_eq!(res, Ok(Ok(expected_name)));
                if c_state.live_until.saturating_sub(seq) <= TTL_THRESHOLD {
                    c_state.live_until = c_state.live_until.max(seq + TTL_EXTEND_TO);
                }
                if c_state.reverse_live_until.saturating_sub(seq) <= TTL_THRESHOLD {
                    c_state.reverse_live_until =
                        c_state.reverse_live_until.max(seq + TTL_EXTEND_TO);
                }
            }
        }

        SubdomainOp::AdvanceWithinWindow { delta } => {
            // Keep all existing entries unarchived in this machine; archival & expiry
            // boundaries are explicitly tested in the expiry state machine below.
            let mut min_remaining = u32::MAX;
            for p in 0..PARENTS.len() {
                if let Some(ref p_state) = model.parents[p] {
                    min_remaining = min_remaining.min(p_state.live_until.saturating_sub(seq));
                    min_remaining =
                        min_remaining.min(p_state.reverse_live_until.saturating_sub(seq));
                }
                if let Some(until) = model.parent_era_live_until[p] {
                    min_remaining = min_remaining.min(until.saturating_sub(seq));
                }
                for c in 0..CHILD_LABELS.len() {
                    if let Some(ref c_state) = model.children[p][c] {
                        min_remaining = min_remaining.min(c_state.live_until.saturating_sub(seq));
                        min_remaining =
                            min_remaining.min(c_state.reverse_live_until.saturating_sub(seq));
                    }
                    if let Some(ref slot) = model.dead_children[p][c] {
                        min_remaining = min_remaining.min(slot.name_live_until.saturating_sub(seq));
                        min_remaining =
                            min_remaining.min(slot.reverse_live_until.saturating_sub(seq));
                    }
                }
            }
            let safe_delta = if min_remaining == u32::MAX {
                delta
            } else {
                delta.min(min_remaining)
            };
            if safe_delta > 0 {
                advance_ledger(env, contract_id, safe_delta);
            }
        }
    }

    Ok(())
}

fn run_subdomain_lifecycle_sequence(ops: Vec<SubdomainOp>) -> Result<(), TestCaseError> {
    let (env, contract_id, client, actors) = setup_stateful_env();
    let mut model = RegistryModel::default();

    for op in ops {
        apply_subdomain_op(&env, &contract_id, &client, &actors, &mut model, op)?;
        check_stateful_invariants(&env, &client, &actors, &mut model)?;
    }

    Ok(())
}

#[derive(Clone, Debug)]
enum ExpiryTrigger {
    WholeSubtreeAtExpiryPlusOne,
    ParentArchivedWhileChildLive,
    ChildArchivedWhileParentLive,
    LastLedgerLiveThenRenewed { extra_extension: u32 },
}

fn expiry_trigger_strategy() -> impl Strategy<Value = ExpiryTrigger> {
    prop_oneof![
        Just(ExpiryTrigger::WholeSubtreeAtExpiryPlusOne),
        Just(ExpiryTrigger::ParentArchivedWhileChildLive),
        Just(ExpiryTrigger::ChildArchivedWhileParentLive),
        (10_000u32..=120_000u32).prop_map(|extra_extension| {
            ExpiryTrigger::LastLedgerLiveThenRenewed { extra_extension }
        }),
    ]
}

fn assert_traps_or_fails<F, T>(op: F) -> Result<(), TestCaseError>
where
    F: FnOnce() -> Result<
        Result<T, soroban_sdk::ConversionError>,
        Result<NamesError, soroban_sdk::InvokeError>,
    >,
{
    let res = panic::catch_unwind(AssertUnwindSafe(op));
    match res {
        Err(_) => Ok(()),
        Ok(Err(_)) => Ok(()),
        Ok(Ok(_)) => Err(TestCaseError::fail(
            "expected operation outside lifetime rules to fail or trap, but it succeeded",
        )),
    }
}

type StatefulEnvBundle = (
    Env,
    Address,
    WraithNamesContractClient<'static>,
    [Address; NUM_ACTORS],
    RegistryModel,
);

fn replay_prefix(prefix: &[SubdomainOp]) -> Result<StatefulEnvBundle, TestCaseError> {
    let (env, contract_id, client, actors) = setup_stateful_env();
    let mut model = RegistryModel::default();
    for op in prefix {
        apply_subdomain_op(&env, &contract_id, &client, &actors, &mut model, op.clone())?;
    }
    Ok((env, contract_id, client, actors, model))
}

fn ensure_target_subtree(
    env: &Env,
    contract_id: &Address,
    client: &WraithNamesContractClient<'_>,
    actors: &[Address; NUM_ACTORS],
    model: &mut RegistryModel,
) -> Result<usize, TestCaseError> {
    let seq = env.ledger().sequence();
    if model.parents[0].is_none() {
        apply_subdomain_op(
            env,
            contract_id,
            client,
            actors,
            model,
            SubdomainOp::RegisterParent {
                actor: 0,
                parent: 0,
            },
        )?;
    }
    let owner_idx = model.parents[0].as_ref().unwrap().owner;
    if !model.is_child_live(0, 0, seq) && !model.any_archived_for_child_register(0, 0, seq) {
        apply_subdomain_op(
            env,
            contract_id,
            client,
            actors,
            model,
            SubdomainOp::RegisterChild {
                actor: owner_idx,
                parent: 0,
                child: 0,
                via_helper: true,
            },
        )?;
    }
    Ok(owner_idx)
}

fn run_subdomain_expiry_sequence(
    prefix: Vec<SubdomainOp>,
    trigger: ExpiryTrigger,
) -> Result<(), TestCaseError> {
    match trigger {
        ExpiryTrigger::WholeSubtreeAtExpiryPlusOne => {
            for probe_kind in 0..6u8 {
                let (env, contract_id, client, actors, mut model) = replay_prefix(&prefix)?;
                let owner_idx =
                    ensure_target_subtree(&env, &contract_id, &client, &actors, &mut model)?;
                let seq = env.ledger().sequence();
                let p_until = model.parents[0].as_ref().unwrap().live_until;
                let c_until = model.children[0][0].as_ref().unwrap().live_until;
                let e_until = model.parent_era_live_until[0].unwrap_or(p_until);
                let max_until = p_until.max(c_until).max(e_until);
                advance_ledger(&env, &contract_id, (max_until - seq) + 1);

                let parent_str = String::from_str(&env, PARENTS[0]);
                let child_str = String::from_str(&env, &dotted_name(0, 0));
                let new_label = String::from_str(&env, CHILD_LABELS[2]);
                let new_sub = String::from_str(&env, &dotted_name(0, 2));
                let child_meta = bytes(&env, &model.children[0][0].as_ref().unwrap().meta);
                let probe_meta = bytes(&env, &model.new_meta());
                let owner = &actors[owner_idx];

                match probe_kind {
                    0 => assert_traps_or_fails(|| client.try_resolve(&child_str))?,
                    1 => assert_traps_or_fails(|| client.try_name_of(&child_meta))?,
                    2 => assert_traps_or_fails(|| {
                        client.try_register_subdomain(owner, &parent_str, &new_label, &probe_meta)
                    })?,
                    3 => {
                        assert_traps_or_fails(|| client.try_register(owner, &new_sub, &probe_meta))?
                    }
                    4 => {
                        assert_traps_or_fails(|| client.try_update(owner, &child_str, &probe_meta))?
                    }
                    _ => assert_traps_or_fails(|| client.try_release(owner, &child_str))?,
                }
            }
        }

        ExpiryTrigger::ParentArchivedWhileChildLive => {
            for probe_kind in 0..5u8 {
                let (env, contract_id, client, actors, mut model) = replay_prefix(&prefix)?;
                let owner_idx =
                    ensure_target_subtree(&env, &contract_id, &client, &actors, &mut model)?;
                let seq = env.ledger().sequence();
                let p_until = model.parents[0].as_ref().unwrap().live_until;
                let extra = p_until.saturating_sub(seq) + 50_000;

                // Keep only the child's own persistent entry alive past parent expiry.
                env.as_contract(&contract_id, || {
                    env.storage().persistent().extend_ttl(
                        &DataKey::Name(name_hash(&env, &dotted_name(0, 0))),
                        extra,
                        extra,
                    );
                });
                advance_ledger(&env, &contract_id, p_until.saturating_sub(seq) + 1);

                let parent_str = String::from_str(&env, PARENTS[0]);
                let child_str = String::from_str(&env, &dotted_name(0, 0));
                let new_label = String::from_str(&env, CHILD_LABELS[2]);
                let probe_meta = bytes(&env, &model.new_meta());
                let owner = &actors[owner_idx];

                match probe_kind {
                    0 => assert_traps_or_fails(|| client.try_resolve(&child_str))?,
                    1 => assert_traps_or_fails(|| {
                        client.try_register_subdomain(owner, &parent_str, &new_label, &probe_meta)
                    })?,
                    2 => {
                        assert_traps_or_fails(|| client.try_update(owner, &child_str, &probe_meta))?
                    }
                    3 => assert_traps_or_fails(|| client.try_release(owner, &child_str))?,
                    _ => assert_traps_or_fails(|| client.try_extend_name_ttl(&child_str, &10_000))?,
                }
            }
        }

        ExpiryTrigger::ChildArchivedWhileParentLive => {
            for probe_kind in 0..3u8 {
                let (env, contract_id, client, actors, mut model) = replay_prefix(&prefix)?;
                let owner_idx =
                    ensure_target_subtree(&env, &contract_id, &client, &actors, &mut model)?;
                let c_until = model.children[0][0].as_ref().unwrap().live_until;
                let seq = env.ledger().sequence();
                let parent_renew = c_until.saturating_sub(seq) + 50_000;

                // Renew parent ONLY — documented invariant: children and era keep their old TTLs.
                client.extend_name_ttl(&String::from_str(&env, PARENTS[0]), &parent_renew);
                advance_ledger(&env, &contract_id, c_until.saturating_sub(seq) + 1);

                let parent_str = String::from_str(&env, PARENTS[0]);
                let child_str = String::from_str(&env, &dotted_name(0, 0));
                let owner = &actors[owner_idx];
                let probe_meta = bytes(&env, &model.new_meta());

                // Parent itself remains live & resolvable.
                let expected_parent_meta = bytes(&env, &model.parents[0].as_ref().unwrap().meta);
                prop_assert_eq!(
                    client.try_resolve(&parent_str),
                    Ok(Ok(expected_parent_meta))
                );

                match probe_kind {
                    0 => assert_traps_or_fails(|| client.try_resolve(&child_str))?,
                    1 => {
                        assert_traps_or_fails(|| client.try_update(owner, &child_str, &probe_meta))?
                    }
                    _ => assert_traps_or_fails(|| client.try_extend_name_ttl(&child_str, &10_000))?,
                }
            }
        }

        ExpiryTrigger::LastLedgerLiveThenRenewed { extra_extension } => {
            let (env, contract_id, client, actors, mut model) = replay_prefix(&prefix)?;
            let _owner_idx =
                ensure_target_subtree(&env, &contract_id, &client, &actors, &mut model)?;
            let seq = env.ledger().sequence();
            let p_until = model.parents[0].as_ref().unwrap().live_until;
            let c_until = model.children[0][0].as_ref().unwrap().live_until;
            let e_until = model.parent_era_live_until[0].unwrap_or(p_until);
            let min_until = p_until.min(c_until).min(e_until);

            // Advance right up to the last live ledger of the earliest-expiring entry (ttl == 0).
            if min_until > seq {
                advance_ledger(&env, &contract_id, min_until - seq);
            }

            let child_str = String::from_str(&env, &dotted_name(0, 0));
            let expected_child_meta = bytes(&env, &model.children[0][0].as_ref().unwrap().meta);
            let expected_ttl = |until: u32| -> u32 {
                let rem = until.saturating_sub(min_until);
                if rem <= TTL_THRESHOLD {
                    TTL_EXTEND_TO
                } else {
                    rem
                }
            };

            let child_key = DataKey::Name(name_hash(&env, &dotted_name(0, 0)));
            let parent_key = DataKey::Name(name_hash(&env, PARENTS[0]));
            let era_key = DataKey::SubdomainEra(name_hash(&env, PARENTS[0]));

            // Resolves on the last live ledger and renews any entry at or below TTL_THRESHOLD.
            prop_assert_eq!(
                client.try_resolve(&child_str),
                Ok(Ok(expected_child_meta.clone()))
            );
            prop_assert_eq!(
                persistent_ttl(&env, &contract_id, &child_key),
                expected_ttl(c_until)
            );
            prop_assert_eq!(
                persistent_ttl(&env, &contract_id, &parent_key),
                expected_ttl(p_until)
            );
            prop_assert_eq!(
                persistent_ttl(&env, &contract_id, &era_key),
                expected_ttl(e_until)
            );

            // Explicit child renewal past original expiry also extends parent + era together.
            let renew_delta = TTL_EXTEND_TO + extra_extension;
            prop_assert_eq!(
                client.try_extend_name_ttl(&child_str, &renew_delta),
                Ok(Ok(()))
            );
            advance_ledger(&env, &contract_id, TTL_EXTEND_TO + 1);
            prop_assert_eq!(client.try_resolve(&child_str), Ok(Ok(expected_child_meta)));
        }
    }

    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig { cases: stateful_cases(), .. ProptestConfig::default() })]

    #[test]
    fn subdomain_stateful_ownership_transfer_and_release(
        ops in prop::collection::vec(subdomain_op_strategy(), 1..=20)
    ) {
        run_subdomain_lifecycle_sequence(ops)?;
    }

    #[test]
    fn subdomain_stateful_expiry_and_lifetime_boundaries(
        prefix in prop::collection::vec(subdomain_op_strategy(), 0..=10),
        trigger in expiry_trigger_strategy()
    ) {
        run_subdomain_expiry_sequence(prefix, trigger)?;
    }
}

/// Rewriting an entry that still exists does not restart its lifetime: `extend_ttl` leaves
/// it alone while more than `TTL_THRESHOLD` ledgers remain. Covers each such rewrite (a
/// retired child replaced, a child updated, an era advanced), with the first sequence being
/// the input that failed in CI.
#[test]
fn subdomain_model_matches_entry_lifetimes_after_rewrites() {
    let register = SubdomainOp::BulkRegisterChildren {
        actor: 3,
        parent: 0,
        include_parent: true,
        second_child: false,
    };
    let release = SubdomainOp::ReleaseParent {
        actor: 3,
        parent: 0,
    };
    let update = SubdomainOp::UpdateChild {
        actor: 3,
        parent: 0,
        child: 0,
    };
    for rewrite in [release, update] {
        for delta in [1, 12_000] {
            let prefix = vec![
                register.clone(),
                SubdomainOp::AdvanceWithinWindow { delta },
                rewrite.clone(),
            ];
            let (env, contract_id, client, actors, mut model) = replay_prefix(&prefix).unwrap();
            ensure_target_subtree(&env, &contract_id, &client, &actors, &mut model).unwrap();

            let live_until =
                |key: DataKey| env.ledger().sequence() + persistent_ttl(&env, &contract_id, &key);
            let parent = model.parents[0].as_ref().unwrap();
            let child = model.children[0][0].as_ref().unwrap();
            assert_eq!(
                (
                    child.live_until,
                    child.reverse_live_until,
                    parent.live_until,
                    model.parent_era_live_until[0].unwrap(),
                ),
                (
                    live_until(DataKey::Name(name_hash(&env, &dotted_name(0, 0)))),
                    live_until(DataKey::Reverse(sha256_bytes(&env, &child.meta))),
                    live_until(DataKey::Name(name_hash(&env, PARENTS[0]))),
                    live_until(DataKey::SubdomainEra(name_hash(&env, PARENTS[0]))),
                ),
                "after {prefix:?}"
            );

            for trigger in [
                ExpiryTrigger::WholeSubtreeAtExpiryPlusOne,
                ExpiryTrigger::ParentArchivedWhileChildLive,
                ExpiryTrigger::ChildArchivedWhileParentLive,
                ExpiryTrigger::LastLedgerLiveThenRenewed {
                    extra_extension: 10_000,
                },
            ] {
                run_subdomain_expiry_sequence(prefix.clone(), trigger).unwrap();
            }
        }
    }
}

/// Bounded deterministic sample run on every PR CI pass so failures reproduce identically
/// across runs without waiting for the expanded nightly corpus (`WRAITH_PROPTEST_CASES`).
#[test]
fn subdomain_bounded_deterministic_sample() {
    let lifecycle_strategy = prop::collection::vec(subdomain_op_strategy(), 1..=16);
    let mut runner = TestRunner::deterministic();
    runner
        .run(&lifecycle_strategy, |ops| {
            run_subdomain_lifecycle_sequence(ops)
        })
        .expect("deterministic subdomain lifecycle property sample failed");

    let expiry_strategy = (
        prop::collection::vec(subdomain_op_strategy(), 0..=8),
        expiry_trigger_strategy(),
    );
    runner
        .run(&expiry_strategy, |(prefix, trigger)| {
            run_subdomain_expiry_sequence(prefix, trigger)
        })
        .expect("deterministic subdomain expiry property sample failed");
}
