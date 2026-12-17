-- Payment Orchestration Platform, PostgreSQL 15+.
-- Status names: docs/03_core_domain/status_model.md

create table merchants (
    id                         uuid primary key,
    name                       text not null,
    status                     text not null check (status in ('ACTIVE', 'SUSPENDED', 'DISABLED')),
    api_key_hash               text not null unique,
    enabled_psps               text[] not null,             -- priority order
    supported_currencies       text[] not null,
    supported_payment_methods  text[] not null,
    min_amount                 bigint not null check (min_amount > 0),
    max_amount                 bigint not null,
    default_processing_mode    text not null default 'AUTO_PROCESS'
        check (default_processing_mode in ('AUTO_PROCESS', 'CREATE_ONLY', 'MANUAL_CONFIRM')),
    three_ds_mode              text not null default 'OPTIONAL'
        check (three_ds_mode in ('DISABLED', 'OPTIONAL', 'FORCED')),
    failover_enabled           boolean not null default true,
    max_attempts               integer not null default 2 check (max_attempts >= 1),
    rate_limit_per_second      integer not null default 100 check (rate_limit_per_second > 0),
    allowed_return_url_hosts   text[] not null default '{}',
    webhook_url                text,
    webhook_secret             text,
    config_version             integer not null default 1,
    created_at                 timestamptz not null default now(),
    updated_at                 timestamptz not null default now(),
    check (max_amount >= min_amount)
);

create table payments (
    id                    uuid primary key,
    merchant_id           uuid not null references merchants (id),
    amount                bigint not null check (amount > 0),        -- minor units
    currency              char(3) not null check (currency ~ '^[A-Z]{3}$'),
    payment_method        text not null,
    payment_method_token  text,
    processing_mode       text not null check (processing_mode in ('AUTO_PROCESS', 'CREATE_ONLY', 'MANUAL_CONFIRM')),
    status                text not null default 'CREATED'
        check (status in ('CREATED', 'PROCESSING', 'REQUIRES_ACTION', 'SUCCEEDED', 'FAILED')),
    pending_reason        text check (pending_reason in
        ('PSP_ASYNC_PROCESSING', 'PSP_RESPONSE_TIMEOUT', 'AWAITING_PSP_AUTHENTICATION_RESULT')),
    failure_code          text,
    failure_category      text,
    failure_retryable     boolean,
    requires_review       boolean not null default false,
    order_id              text not null,
    customer_id           text,
    description           text,
    return_url            text,
    browser_info          jsonb,
    customer_ip           inet,
    metadata              jsonb not null default '{}',
    next_action           jsonb,
    config_snapshot       jsonb not null,
    correlation_id        text not null,
    created_at            timestamptz not null default now(),
    updated_at            timestamptz not null default now(),
    check ((status = 'FAILED') = (failure_code is not null)),
    check (next_action is null or status = 'REQUIRES_ACTION')
);
create index payments_by_merchant on payments (merchant_id, created_at desc);

create table routing_decisions (
    id                   uuid primary key,
    payment_id           uuid not null references payments (id),
    attempt_number       integer not null check (attempt_number >= 1),
    selected_psp         text not null,
    candidate_psps       text[] not null,
    fallback_order       text[] not null default '{}',
    strategy_type        text not null check (strategy_type in ('PRIORITY')),
    decision_reason      text not null,
    input_parameters     jsonb not null,
    constraints_applied  jsonb not null default '[]',
    created_at           timestamptz not null default now(),
    unique (payment_id, attempt_number)
);

create table payment_attempts (
    id                   uuid primary key,
    payment_id           uuid not null references payments (id),
    routing_decision_id  uuid not null unique references routing_decisions (id),
    attempt_number       integer not null check (attempt_number >= 1),
    psp                  text not null check (psp in ('stripe', 'simulator')),
    status               text not null default 'CREATED'
        check (status in ('CREATED', 'PROCESSING', 'PENDING', 'REQUIRES_ACTION',
                          'PENDING_UNKNOWN', 'SUCCEEDED', 'FAILED')),
    is_active            boolean generated always as (status not in ('SUCCEEDED', 'FAILED')) stored,
    amount               bigint not null check (amount > 0),
    currency             char(3) not null,
    failure_code         text,
    psp_reference        text,
    psp_idempotency_key  text not null unique,
    request_payload      jsonb,
    response_payload     jsonb,
    webhook_payload      jsonb,
    latency_ms           integer,
    next_sync_at         timestamptz,
    sync_count           integer not null default 0,
    created_at           timestamptz not null default now(),
    updated_at           timestamptz not null default now(),
    unique (payment_id, attempt_number),
    unique (psp, psp_reference)
);
-- BR-PP-001: one active attempt. ADR-005: never two successful ones.
create unique index one_active_attempt on payment_attempts (payment_id) where is_active;
create unique index one_successful_attempt on payment_attempts (payment_id) where status = 'SUCCEEDED';
create index attempts_to_sync on payment_attempts (next_sync_at) where is_active;

create table authentication_sessions (
    id                  uuid primary key,
    payment_id          uuid not null references payments (id),
    payment_attempt_id  uuid not null unique references payment_attempts (id),
    status              text not null check (status in ('ACTIVE', 'COMPLETED', 'FAILED', 'EXPIRED')),
    psp_reference       text,
    next_action         jsonb not null,
    return_url          text not null,
    expires_at          timestamptz not null,
    created_at          timestamptz not null default now(),
    updated_at          timestamptz not null default now()
);
create index sessions_to_expire on authentication_sessions (expires_at) where status = 'ACTIVE';

create table psp_webhook_events (
    id                  uuid primary key,
    psp                 text not null check (psp in ('stripe', 'simulator')),
    psp_event_id        text not null,
    event_type          text not null,
    payment_attempt_id  uuid references payment_attempts (id),
    outcome             text not null check (outcome in ('APPLIED', 'IGNORED', 'UNMATCHED', 'REJECTED')),
    payload             jsonb not null,
    received_at         timestamptz not null default now(),
    unique (psp, psp_event_id)                                      -- BR-3DS-014
);

create table transactions (
    id                     uuid primary key,
    payment_id             uuid not null references payments (id),
    payment_attempt_id     uuid not null references payment_attempts (id),
    parent_transaction_id  uuid references transactions (id),
    type                   text not null check (type in ('AUTHENTICATION', 'SALE')),
    status                 text not null check (status in ('PENDING', 'SUCCESS', 'FAILED')),
    source                 text not null check (source in ('PSP_RESPONSE', 'PSP_WEBHOOK', 'STATUS_SYNC', 'PLATFORM')),
    amount                 bigint not null check (amount > 0),
    currency               char(3) not null,
    psp                    text not null,
    psp_reference          text,
    reason                 text,
    authentication_flow    text check (authentication_flow in ('FRICTIONLESS', 'CHALLENGE', 'REDIRECT')),
    authentication_result  text,
    dedupe_key             text not null unique,
    request_payload        jsonb,
    response_payload       jsonb,
    created_at             timestamptz not null default now()
);
create index transactions_by_payment on transactions (payment_id, created_at);

create table idempotency_records (
    id                         uuid primary key,
    merchant_id                uuid not null references merchants (id),
    operation_type             text not null check (operation_type in ('PAYMENT_CREATION', 'PAYMENT_PROCESSING')),
    scope_payment_id           uuid references payments (id),       -- null for creation
    idempotency_key            text not null,
    request_hash               text not null,
    status                     text not null check (status in ('IN_PROGRESS', 'COMPLETED', 'FAILED_RETRYABLE')),
    response_status            integer,
    response_body              jsonb,
    payment_id                 uuid references payments (id),
    payment_attempt_id         uuid references payment_attempts (id),
    routing_decision_id        uuid references routing_decisions (id),
    authentication_session_id  uuid references authentication_sessions (id),
    created_at                 timestamptz not null default now(),
    expires_at                 timestamptz not null,
    unique nulls not distinct (merchant_id, operation_type, scope_payment_id, idempotency_key),
    check ((operation_type = 'PAYMENT_PROCESSING') = (scope_payment_id is not null)),
    check (operation_type <> 'PAYMENT_CREATION' or payment_id is not null),
    check (status <> 'COMPLETED' or (response_status is not null and response_body is not null))
);

-- Outbox. It is also the event journal shown by GET /v1/payments/{id}/events.
create table outbox_events (
    id               uuid primary key,
    seq              bigint generated always as identity,
    merchant_id      uuid not null references merchants (id),
    payment_id       uuid references payments (id),
    event_type       text not null,
    payload          jsonb not null,
    created_at       timestamptz not null default now(),
    published_at     timestamptz,
    publish_count    integer not null default 0,
    next_publish_at  timestamptz not null default now()
);
create index outbox_unpublished on outbox_events (next_publish_at) where published_at is null;
create index events_by_payment on outbox_events (payment_id, seq);

create table merchant_webhook_deliveries (
    id                    uuid primary key,
    outbox_event_id       uuid not null unique references outbox_events (id),
    merchant_id           uuid not null references merchants (id),
    url                   text not null,
    status                text not null default 'PENDING' check (status in ('PENDING', 'DELIVERED', 'EXHAUSTED')),
    attempt_count         integer not null default 0,
    next_attempt_at       timestamptz not null default now(),
    last_response_status  integer,
    last_error            text,
    created_at            timestamptz not null default now(),
    updated_at            timestamptz not null default now()
);
create index deliveries_due on merchant_webhook_deliveries (next_attempt_at) where status = 'PENDING';

-- UC-001 BR-015: requests per merchant per second.
create table rate_limit_windows (
    merchant_id    uuid not null references merchants (id),
    window_second  bigint not null,
    request_count  integer not null default 1,
    primary key (merchant_id, window_second)
);

create table payment_status_history (
    id          bigint generated always as identity primary key,
    payment_id  uuid not null references payments (id),
    from_status text,
    to_status   text not null,
    created_at  timestamptz not null default now()
);

-- Status machine enforced by the database ----------------------------------

create function check_payment_transition() returns trigger language plpgsql as $$
begin
    if new.status = old.status then
        return new;
    end if;
    if not (
        (old.status = 'CREATED'         and new.status in ('PROCESSING', 'FAILED')) or
        (old.status = 'PROCESSING'      and new.status in ('REQUIRES_ACTION', 'SUCCEEDED', 'FAILED')) or
        (old.status = 'REQUIRES_ACTION' and new.status in ('PROCESSING', 'SUCCEEDED', 'FAILED')) or
        (old.status = 'FAILED'          and new.status = 'SUCCEEDED'
                                        and old.failure_code = 'AUTHENTICATION_EXPIRED')
    ) then
        raise exception 'invalid payment transition % -> %', old.status, new.status
            using errcode = 'check_violation';
    end if;
    return new;
end $$;

create trigger payments_transition before update of status on payments
    for each row execute function check_payment_transition();

create function check_attempt_transition() returns trigger language plpgsql as $$
begin
    if new.status = old.status then
        return new;
    end if;
    if not (
        (old.status = 'CREATED'         and new.status in ('PROCESSING', 'FAILED')) or
        (old.status = 'PROCESSING'      and new.status in ('PENDING', 'REQUIRES_ACTION', 'PENDING_UNKNOWN', 'SUCCEEDED', 'FAILED')) or
        (old.status = 'PENDING'         and new.status in ('REQUIRES_ACTION', 'PENDING_UNKNOWN', 'SUCCEEDED', 'FAILED')) or
        (old.status = 'REQUIRES_ACTION' and new.status in ('PENDING', 'PENDING_UNKNOWN', 'SUCCEEDED', 'FAILED')) or
        (old.status = 'PENDING_UNKNOWN' and new.status in ('PENDING', 'REQUIRES_ACTION', 'SUCCEEDED', 'FAILED')) or
        (old.status = 'FAILED'          and new.status = 'SUCCEEDED'
                                        and old.failure_code = 'AUTHENTICATION_EXPIRED')
    ) then
        raise exception 'invalid attempt transition % -> %', old.status, new.status
            using errcode = 'check_violation';
    end if;
    return new;
end $$;

create trigger attempts_transition before update of status on payment_attempts
    for each row execute function check_attempt_transition();

create function record_payment_status() returns trigger language plpgsql as $$
begin
    if tg_op = 'INSERT' then
        insert into payment_status_history (payment_id, to_status) values (new.id, new.status);
    elsif new.status <> old.status then
        insert into payment_status_history (payment_id, from_status, to_status)
        values (new.id, old.status, new.status);
    end if;
    return null;
end $$;

create trigger payments_history after insert or update of status on payments
    for each row execute function record_payment_status();

-- Append-only tables (BR-PP-004, routing decision immutability) ------------

create function forbid_change() returns trigger language plpgsql as $$
begin
    raise exception '% is append-only', tg_table_name using errcode = 'restrict_violation';
end $$;

create trigger transactions_append_only before update or delete on transactions
    for each row execute function forbid_change();
create trigger routing_decisions_append_only before update or delete on routing_decisions
    for each row execute function forbid_change();
create trigger history_append_only before update or delete on payment_status_history
    for each row execute function forbid_change();
