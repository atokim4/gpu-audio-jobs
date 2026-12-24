create table naive_jobs (
  id uuid primary key,
  title text not null,
  status text not null default 'processing',
  provider_job_id text,
  output_key text
);
create index on naive_jobs (provider_job_id);
create table naive_charges (
  id bigint primary key generated always as identity,
  job_id uuid not null references naive_jobs (id),
  amount_microusd bigint not null
);
