-- Storage of the PSP simulator. It plays an external provider, so the platform
-- never reads these tables; only src/simulator does.

create table simulator_settings (
    id    boolean primary key default true check (id),
    down  boolean not null default false
);
insert into simulator_settings (id) values (true);

create table simulator_charges (
    reference           text primary key,
    idempotency_key     text not null unique,
    payment_attempt_id  text not null,
    token               text not null,
    amount              bigint not null,
    currency            text not null,
    status              text not null check (status in ('succeeded', 'failed', 'processing', 'requires_action')),
    decline_code        text,
    created_at          timestamptz not null
);

create table simulator_webhooks (
    id         bigint generated always as identity primary key,
    event_id   text not null,
    body       text not null,
    due_at     timestamptz not null,
    delivered  boolean not null default false,
    tries      integer not null default 0
);
