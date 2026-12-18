create table if not exists users(id bigserial primary key, email text unique not null, name text, created_at timestamptz default now());
create table if not exists sessions(id text primary key, user_id bigint references users(id) on delete cascade, expires_at timestamptz not null);
create table if not exists login_tokens(token text primary key, email text not null, next text, expires_at timestamptz not null, used_at timestamptz);
create table if not exists audits(id text primary key, brand text not null, email text not null, site text, lang text default 'ar', status text not null,
  result jsonb, score int, error text, retries int default 0, ip text, created_at timestamptz default now(), finished_at timestamptz);
create index if not exists audits_email on audits(email);
create table if not exists leads(email text primary key, source text, created_at timestamptz default now());
create table if not exists profiles(user_id bigint primary key references users(id) on delete cascade, brand text, site text, niche text, market text,
  competitors text[], questions text[], updated_at timestamptz);
create table if not exists subscriptions(id bigserial primary key, user_id bigint references users(id) on delete cascade, plan text not null,
  provider text not null, provider_id text unique, status text not null, created_at timestamptz default now());
create table if not exists articles(id bigserial primary key, user_id bigint references users(id) on delete cascade, title text not null, url text,
  site text, status text default 'scheduled', published_at timestamptz, created_at timestamptz default now());
create table if not exists posts(slug text primary key, title text not null, excerpt text, html text not null, lang text default 'ar', published_at timestamptz);
create table if not exists reports(id bigserial primary key, user_id bigint references users(id) on delete cascade, month date, score int, data jsonb, created_at timestamptz default now());
create table if not exists settings(key text primary key, value text not null, updated_at timestamptz default now());
alter table audits add column if not exists followup int default 0;
alter table leads add column if not exists unsub boolean default false;
alter table audits add column if not exists niche text;
