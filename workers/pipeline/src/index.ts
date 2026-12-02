import { diagnoseFailures, recoverFailures, recoveryProgress, throughputStatus } from './failure-recovery';
import { moviePrompt, MOVIE_SYSTEM } from './movie-prompt';
import { reserveCapacity, recordCapacity, capacityStatus, plannedCapacity } from './groq-capacity';
import { GeminiClient, RetryableError } from '../../../functions/_lib/gemini.js';
import { buildMovieDocument, EMBEDDING_SCHEMA_VERSION } from '../../../functions/_lib/recommender.js';
import { writeAudit } from '../../../functions/_lib/audit.js';
import { runGeminiHealth } from '../../../functions/_lib/gemini-health.js';
import { discoveryQueries, splitDateInterval } from './queries';
import { MAX_JOB_ATTEMPTS, BACKLOG_OVERSCAN, COLLECTION_BACKLOG_BUDGET, COLLECTION_BACKLOG_SQL, EMBEDDING_BACKLOG_BUDGET, EMBEDDING_BACKLOG_SQL, ENRICHMENT_BACKLOG_BUDGET, ENRICHMENT_BACKLOG_SQL, HISTORICAL_DISCOVERY_BUDGET, HISTORICAL_DISCOVERY_DUE_SQL, PIPELINE_BUDGET, RECENT_DISCOVERY_BUDGET, RECENT_DISCOVERY_DUE_SQL, STALE_JOBS_SQL, STALE_JOB_MINUTES, retryDelaySeconds, shouldRetry, stableDiscoveryKey } from './job-policy';
import { classifyProviderError } from './provider-errors';
import { closeCircuit, circuitState, openCircuit, validateEnrichment, ENRICHMENT_JSON_SCHEMA } from './generation-provider';
import { createMovieGenerationProvider, isMovieGenerationEnabled, DEFAULT_GROQ_MODEL, GENERATION_CIRCUIT } from './generation-factory';
import { laneEnabled, queryDiscoveryLane, readPipelineControl, updatePipelineControl } from './pipeline-control';
import { handleRecommendationGeneration } from './recommendation-generation';

type JobType = 'DISCOVER_QUERY' | 'INDEX_MOVIE' | 'FETCH_MOVIE' | 'ENRICH_MOVIE' | 'EMBED_MOVIE' | 'REFRESH_MOVIE' | 'REEMBED_MOVIE';
type Job = { type: JobType; key: string; payload: Record<string, unknown>; publicationToken?: string };
interface Env {
  MOOVIBE_LIBRARY: D1Database;
  MOVIE_VECTORS: VectorizeIndex;
  PIPELINE_QUEUE: Queue<Job>;
  GEMINI_API_KEY: string;
  TMDB_API_KEY: string;
  ADMIN_TOKEN?: string;
  GROQ_CAPACITY_MODE?: string;
  QUEUE_LOCAL_ADMISSION_ENABLED?: string;
  QUEUE_DIRECT_FALLBACK_ENABLED?: string;
  GEMINI_PROJECT_LABEL?: string;
  EMBEDDING_MODEL: string;
  EMBEDDING_DIMENSIONS: string;
  EMBEDDING_SCHEMA_VERSION: string;
  MOVIE_GENERATION_PROVIDER?: string;
  MOVIE_GENERATION_MODEL?: string;
  MOVIE_GENERATION_ENABLED?: string;
  MOVIE_GENERATION_PILOT_LIMIT?: string;
  // Legacy secret name, now interpreted exclusively as a GroqCloud key.
  XAI_API_KEY?: string;
}
const TMDB = 'https://api.themoviedb.org/3';
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    }
  });
const log = (event: string, data: Record<string, unknown> = {}) =>
  console.log(
    JSON.stringify({
      service: 'moovibe-pipeline',
      event,
      at: new Date().toISOString(),
      ...data
    })
  );
const audit = async (env: Env, trace: Record<string, unknown>) => {
  try {
    await writeAudit(env, trace);
  } catch (error: any) {
    log('audit_log_failed', {
      stage: trace.stage,
      error: String(error?.message || error).slice(0, 300)
    });
  }
};

async function tmdb(env: Env, path: string, params: Record<string, unknown> = {}) {
  const url = new URL(TMDB + path);
  url.searchParams.set('api_key', env.TMDB_API_KEY);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Moovibe/2.0' }
  });
  if ([429, 500, 502, 503, 504].includes(response.status)) throw new RetryableError(`TMDb transient ${response.status}`, Number(response.headers.get('Retry-After') || 0));
  if (!response.ok) throw new Error(`TMDb ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response.json<any>();
}

// Three standard operations (write/read/delete), plus 2,000 reserved account
// operations for retries, DLQ and other producers. This is NOT account telemetry.
const QUEUE_DAILY_BUDGET = 8000;
async function queueTransportStatus(env: Env) {
  const row=await env.MOOVIBE_LIBRARY.prepare(`SELECT *, 'local_reservation_estimate' AS measurement FROM queue_transport WHERE id=1`).first<any>();
  return {...row, daily_local_budget:QUEUE_DAILY_BUDGET, account_free_limit:10000, account_actual_operations:null, safety_operations:2000, local_admission_enabled:env.QUEUE_LOCAL_ADMISSION_ENABLED!=='false'};
}
async function publishJob(env: Env, job: Job, options: { delaySeconds?: number } = {}) {
  const token=crypto.randomUUID();
  // Acquire ownership BEFORE charging: duplicate publishers spend no Queue budget.
  const lease=await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET queue_publication_token=?,publication_state='publishing',queue_lease_until=datetime('now','+5 minutes')
    WHERE job_key=? AND status='queued' AND (available_at IS NULL OR available_at<=datetime('now',?))
    AND (queue_lease_until IS NULL OR queue_lease_until<=CURRENT_TIMESTAMP)`)
    .bind(token,job.key,`+${Math.min(43200,Math.max(0,options.delaySeconds||0))} seconds`).run();
  if(!lease.meta.changes) return false;
  const gate=await env.MOOVIBE_LIBRARY.prepare(`UPDATE queue_transport SET
    estimated_operations=CASE WHEN day=date('now') THEN estimated_operations+3 ELSE 3 END,day=date('now')
    WHERE id=1 AND (blocked_until IS NULL OR blocked_until<=CURRENT_TIMESTAMP)
    AND (?=1 OR day<>date('now') OR estimated_operations+3<=?)`).bind(env.QUEUE_LOCAL_ADMISSION_ENABLED==='false'?1:0,QUEUE_DAILY_BUDGET).run();
  if(!gate.meta.changes) {
    await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET publication_state='queue_quota',queue_lease_until=NULL,queue_publication_token=NULL WHERE job_key=? AND queue_publication_token=?`).bind(job.key,token).run();
    return false;
  }
  try {
    // Mark ambiguity BEFORE crossing the network boundary: a Worker crash
    // after send must never turn a real message into a five-minute lease.
    await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET publication_state='publication_unknown',queue_lease_until=datetime('now','+24 hours','+5 minutes') WHERE job_key=? AND queue_publication_token=?`).bind(job.key,token).run();
    await env.PIPELINE_QUEUE.send({...job,publicationToken:token},options);
    // Confirmed delivery is protected for retention + five-minute grace.
    await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET publication_state='awaiting_delivery',queue_lease_until=datetime('now','+24 hours','+5 minutes') WHERE job_key=? AND status='queued' AND queue_publication_token=?`).bind(job.key,token).run();
    return true;
  } catch(error:any) {
    const limited=/10253|FreeTierLimitExceeded|daily.*operations.*limit/i.test(String(error?.message||error));
    // Explicit rejection means no message exists. Network errors are ambiguous;
    // preserve ownership for retention instead of blindly resending.
    await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET publication_state=?,queue_lease_until=CASE WHEN ? THEN NULL ELSE datetime('now','+24 hours','+5 minutes') END WHERE job_key=? AND queue_publication_token=?`)
      .bind(limited?'queue_quota':'publication_unknown',limited?1:0,job.key,token).run();
    const changed=await env.MOOVIBE_LIBRARY.prepare(`UPDATE queue_transport SET blocked_until=CASE WHEN ? THEN datetime('now','start of day','+1 day','+5 minutes') ELSE datetime('now','+15 minutes') END,reason=? WHERE id=1 AND (blocked_until IS NULL OR blocked_until<=CURRENT_TIMESTAMP)`)
      .bind(limited?1:0,limited?'QUEUE_FREE_TIER_10253':'QUEUE_UNAVAILABLE').run();
    if(changed.meta.changes) log('queue_transport_blocked',{classification:limited?'QUEUE_FREE_TIER_10253':'QUEUE_UNAVAILABLE',stage:'publish',durable_jobs_preserved:true});
    return false;
  }
}

async function enqueue(env: Env, job: Job, delaySeconds = 0) {
  // Never reset attempts on error->queued: the job keeps its retry budget so a
  // persistent cause cannot loop forever. Explicit recovery resets attempts.
  const result = await env.MOOVIBE_LIBRARY.prepare(`INSERT INTO pipeline_jobs(job_key,type,payload_json,status,available_at) VALUES(?,?,?,'queued',datetime('now',?)) ON CONFLICT(job_key) DO UPDATE SET type=excluded.type,payload_json=excluded.payload_json,status='queued',last_error=NULL,available_at=excluded.available_at,started_at=NULL,completed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE pipeline_jobs.status='paused' OR (pipeline_jobs.status='done' AND (pipeline_jobs.available_at IS NULL OR pipeline_jobs.available_at<=CURRENT_TIMESTAMP))`).bind(job.key, job.type, JSON.stringify(job.payload), `+${delaySeconds} seconds`).run();
  if (result.meta.changes) return publishJob(env, job, { delaySeconds });
  return Boolean(result.meta.changes);
}

const DISCOVERY_SEED_KEY = 'discovery_seed_version';
type SeedResult = {
  skipped: boolean;
  inserted: number;
  updated: number;
  unchanged: number;
};

// Static discovery definitions are content-hashed so the cron can detect code
// changes with a single 1-row read instead of rewriting every query each run.
async function discoverySeedVersion(): Promise<string> {
  const canonical = discoveryQueries()
    .map((q) => `${q.id}\n${q.label}\n${JSON.stringify(q.params)}`)
    .join('\n');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Differential seed: reads current rows first and writes only definitions that
// are genuinely new or changed, so a second run over unchanged definitions
// performs zero row writes. legacy-* provenance rows are never selected as
// targets, inserted, or updated (is_executable stays 0 and untouched).
async function seedQueries(env: Env): Promise<Omit<SeedResult, 'skipped'>> {
  const definitions = discoveryQueries();
  const existing = await env.MOOVIBE_LIBRARY.prepare(`SELECT query_id,label,params_json,is_executable FROM collection_queries WHERE query_id NOT LIKE 'legacy-%'`).all<{
    query_id: string;
    label: string;
    params_json: string;
    is_executable: number;
  }>();
  const rows = new Map(existing.results.map((r) => [r.query_id, r]));
  const statements: D1PreparedStatement[] = [];
  let inserted = 0,
    updated = 0,
    unchanged = 0;
  for (const q of definitions) {
    const params = JSON.stringify(q.params);
    const row = rows.get(q.id);
    if (!row) {
      statements.push(env.MOOVIBE_LIBRARY.prepare(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_run_at) VALUES(?,?,?,1,'pending',CURRENT_TIMESTAMP) ON CONFLICT(query_id) DO NOTHING`).bind(q.id, q.label, params));
      inserted++;
    } else if (row.label !== q.label || row.params_json !== params || row.is_executable !== 1) {
      statements.push(env.MOOVIBE_LIBRARY.prepare(`UPDATE collection_queries SET label=?,params_json=?,is_executable=1 WHERE query_id=? AND query_id NOT LIKE 'legacy-%'`).bind(q.label, params, q.id));
      updated++;
    } else unchanged++;
  }
  for (let i = 0; i < statements.length; i += 80) await env.MOOVIBE_LIBRARY.batch(statements.slice(i, i + 80));
  return { inserted, updated, unchanged };
}

// Bootstrap/sync separated from the cron hot path: runs only when the stored
// definition version differs from the code (fresh database or a deploy that
// added/changed discovery queries), or when forced via POST /admin/seed.
async function syncDiscoverySeed(env: Env, force = false): Promise<SeedResult> {
  const version = await discoverySeedVersion();
  const stored = await env.MOOVIBE_LIBRARY.prepare(`SELECT value FROM system_state WHERE key=?`).bind(DISCOVERY_SEED_KEY).first<{ value: string }>();
  if (!force && stored?.value === version)
    return {
      skipped: true,
      inserted: 0,
      updated: 0,
      unchanged: discoveryQueries().length
    };
  const result = await seedQueries(env);
  if (stored?.value !== version) await env.MOOVIBE_LIBRARY.prepare(`INSERT INTO system_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`).bind(DISCOVERY_SEED_KEY, version).run();
  log('discovery_seed_sync', { ...result });
  return { skipped: false, ...result };
}

async function recoverJobs(env: Env) {
  const stale = await env.MOOVIBE_LIBRARY.prepare(STALE_JOBS_SQL).bind(`-${STALE_JOB_MINUTES} minutes`, 100).all<Job & { job_key: string; payload_json: string; attempts: number }>();
  let recovered = 0;
  for (const row of stale.results) {
    try {
      const error = `stale lease recovered after ${STALE_JOB_MINUTES} minutes`;
      if(row.attempts>=MAX_JOB_ATTEMPTS) {
        await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET status='error',last_error=?,updated_at=CURRENT_TIMESTAMP WHERE job_key=? AND status='running' AND updated_at<datetime('now',?)`).bind('[STALE_RETRY_EXHAUSTED] '+error,row.job_key,`-${STALE_JOB_MINUTES} minutes`).run();
        continue;
      }
      const changed = await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET status='queued',last_error=?,available_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE job_key=? AND status='running' AND updated_at < datetime('now',?)`).bind(error, row.job_key, `-${STALE_JOB_MINUTES} minutes`).run();
      if (changed.meta.changes) {
        const payload = JSON.parse(row.payload_json);
        if (row.type === 'DISCOVER_QUERY') await env.MOOVIBE_LIBRARY.prepare(`UPDATE collection_queries SET status='pending',last_error=?,updated_at=CURRENT_TIMESTAMP WHERE query_id=? AND is_executable=1 AND status='running'`).bind(error, String(payload.query_id)).run();
        if (!await publishJob(env, { type: row.type as JobType, key: row.job_key, payload })) break;
        recovered++;
        log('job_retry', { job_key: row.job_key, type: row.type, attempt: row.attempts, error });
      }
    } catch (error: any) {
      log('job_recovery_failed', { stage: 'stale_job', job_key: row.job_key, type: row.type, error: String(error?.message || error).slice(0, 300) });
    }
  }
  // Outbox repair: a crash between the D1 insert and Queue.send must not strand work.
  const stranded = await env.MOOVIBE_LIBRARY.prepare(`SELECT job_key,type,payload_json FROM pipeline_jobs WHERE status='queued' AND (queue_lease_until IS NULL OR queue_lease_until<=CURRENT_TIMESTAMP) AND (available_at IS NULL OR available_at<=CURRENT_TIMESTAMP) ORDER BY (type='DISCOVER_QUERY'),updated_at LIMIT 100`).all<any>();
  let repaired = 0;
  const generationCircuit=await circuitState(env.MOOVIBE_LIBRARY,GENERATION_CIRCUIT);
  const generationReady=isMovieGenerationEnabled(env as any) && !generationCircuit.open && (env.GROQ_CAPACITY_MODE==='provider' || (await plannedCapacity(env.MOOVIBE_LIBRARY,env as any))>0);
  for (const row of stranded.results) {
    if (row.type === 'ENRICH_MOVIE' && !generationReady) continue;
    try {
      if (!await publishJob(env, { type: row.type, key: row.job_key, payload: JSON.parse(row.payload_json) })) break;
      await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET updated_at=CURRENT_TIMESTAMP WHERE job_key=? AND status='queued'`).bind(row.job_key).run();
      repaired++;
    } catch (error: any) {
      log('job_recovery_failed', { stage: 'queued_outbox', job_key: row.job_key, type: row.type, error: String(error?.message || error).slice(0, 300) });
    }
  }
  return { stale: recovered, stranded: repaired };
}

// Failures caused by bugs that are already fixed in code. Only these exact
// error fingerprints are requeued, so a general backlog of unrelated terminal
// errors is never touched.
const KNOWN_FAILURE_RULES: {
  type: 'ENRICH_MOVIE' | 'FETCH_MOVIE';
  like: string;
  reason: string;
}[] = [
  {
    type: 'ENRICH_MOVIE',
    like: '%Illegal invocation%',
    reason: 'GeminiClient fetch binding fixed'
  },
  {
    type: 'FETCH_MOVIE',
    like: '%UNIQUE constraint failed: genres.name%',
    reason: 'genre identity resolution fixed'
  }
];

// Safe mode: MOVIE_GENERATION_ENABLED=false (default) blocks ALL new paid
// Groq generations — cron, queue consumers and INDEX_MOVIE — without losing
// messages or marking jobs as errors. Jobs wait with a long cooldown.
// Pilot cap bounds daily HTTP attempts globally, including concurrent jobs.
async function pilotCountToday(db: D1Database): Promise<number> {
  return (await pilotStatsToday(db)).count;
}
// Metricas do piloto (1 escrita best-effort por chamada concluida): cada
// tentativa HTTP admitida ja incrementou count+attempts no gate; aqui o
// desfecho (success|failed) e registrado para distinguir tentativas, sucessos
// e falhas no /admin/providers. success+failed == attempts sempre. Linhas
// legadas (sem attempts) tratam count como attempts. Nunca falha o job.
async function pilotStatsToday(db: D1Database): Promise<{ count: number; attempts: number; success: number; failed: number }> {
  const zero = { count: 0, attempts: 0, success: 0, failed: 0 };
  try {
    const row = await db.prepare(`SELECT value FROM system_state WHERE key='gen_pilot_count:groq'`).bind().first<{ value: string }>().catch(() => null);
    if (!row?.value) return zero;
    const v = JSON.parse(row.value);
    if (v.day !== new Date().toISOString().slice(0, 10)) return zero;
    return { count: Number(v.count) || 0, attempts: Number(v.attempts ?? v.count) || 0, success: Number(v.success) || 0, failed: Number(v.failed) || 0 };
  } catch { return zero; }
}
async function pilotTally(db: D1Database, field: 'success' | 'failed'): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  try {
    await db.prepare(`UPDATE system_state SET value=json_set(value,'$."${field}"',CAST(COALESCE(json_extract(value,'$."${field}"'),0) AS INTEGER)+1),updated_at=CURRENT_TIMESTAMP WHERE key='gen_pilot_count:groq' AND COALESCE(json_extract(value,'$.day'),'')=?`)
      .bind(day).run();
  } catch { /* best-effort */ }
}
// Pilot cap atomico (2 escritas, decisao em 1 UPDATE condicional):
// 1) INSERT OR IGNORE cria a linha do contador se inexistente.
// 2) UPDATE admite UMA tentativa HTTP real SOMENTE se (dia<>hoje => reseta) OU
//    (mesmo dia E count<limite), incrementando count E attempts juntos. O D1
//    serializa escritas na mesma linha, logo N workers concorrentes produzem
//    no maximo `cap` admissoes com changes=1 — cada HTTP real tem sua vaga.
//    Quem recebe changes=0 foi adiado e NAO chama o provedor. Sem devolucao:
//    tentativa admitida conta mesmo se falhar (inclusive timeouts).
// Virada de dia UTC: dia<>hoje reinicia em 1 automaticamente.
async function pilotConsume(db: D1Database, limit: number): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10);
  const cap = Math.max(1, Math.min(800, Number(limit) || 3));
  try {
    await db.prepare(`INSERT INTO system_state(key,value,updated_at) VALUES('gen_pilot_count:groq',?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO NOTHING`)
      .bind(JSON.stringify({ day: '', count: 0, attempts: 0, success: 0, failed: 0 })).run();
    const r = await db.prepare(
      `UPDATE system_state SET value=CASE WHEN COALESCE(json_extract(value,'$.day'),'')<>? THEN ? ELSE json_set(json_set(value,'$.count',CAST(COALESCE(json_extract(value,'$.count'),0) AS INTEGER)+1),'$.attempts',CAST(COALESCE(json_extract(value,'$.attempts'),0) AS INTEGER)+1) END, updated_at=CURRENT_TIMESTAMP WHERE key='gen_pilot_count:groq' AND (COALESCE(json_extract(value,'$.day'),'')<>? OR CAST(COALESCE(json_extract(value,'$.count'),0) AS INTEGER)<?)`
    ).bind(day, JSON.stringify({ day, count: 1, attempts: 1, success: 0, failed: 0 }), day, cap).run();
    return Boolean(r.meta.changes);
  } catch { return false; }
}

// Controlled migration recovery: stage-aware for ENRICH_MOVIE + INDEX_MOVIE
// generation failures. Skips complete movies, caps batches, dry-run safe,
// idempotent, never touches done jobs. INDEX_MOVIE recovers to the minimal
// stage: enrich (no enrichment), embed (enriched, no vector), or index
// (no collection) — never redoes finished steps.
const GEN_ERROR_LIKE = `(j.last_error LIKE '%Gemini%' OR j.last_error LIKE '%RATE_LIMITED%' OR j.last_error LIKE '%QUOTA%' OR j.last_error LIKE '%Illegal invocation%' OR j.last_error LIKE '%Empty response%' OR j.last_error LIKE '%xAI%' OR j.last_error LIKE '%Groq%' OR j.last_error LIKE '%INVALID_CREDENTIAL%' OR j.last_error LIKE '%GENERATION_DEFERRED%' OR j.last_error LIKE '%INVALID_GENERATION_OUTPUT%')`;
export async function recoverGenerationBacklog(env: Env, limit = 25, dryRun = false) {
  const cap = Math.max(1, Math.min(100, Number(limit) || 25));
  const enrichRows = await env.MOOVIBE_LIBRARY.prepare(
    `SELECT j.job_key,j.payload_json FROM pipeline_jobs j JOIN movies m ON m.tmdb_id=CAST(json_extract(j.payload_json,'$.tmdb_id') AS INTEGER)
     WHERE j.status='error' AND j.type='ENRICH_MOVIE' AND m.enrichment_status<>'complete' AND ${GEN_ERROR_LIKE}
     ORDER BY j.updated_at ASC LIMIT ?`).bind(cap).all<{ job_key: string; payload_json: string }>();
  const indexRows = await env.MOOVIBE_LIBRARY.prepare(
    `SELECT j.job_key,j.payload_json,m.collection_status,m.enrichment_status,m.embedding_status FROM pipeline_jobs j JOIN movies m ON m.tmdb_id=CAST(json_extract(j.payload_json,'$.tmdb_id') AS INTEGER)
     WHERE j.status='error' AND j.type='INDEX_MOVIE' AND m.embedding_status<>'complete' AND ${GEN_ERROR_LIKE}
     ORDER BY j.updated_at ASC LIMIT ?`).bind(cap).all<any>();
  // Plano por tipo com budgets separados: os ENRICH diretos nunca consomem a
  // cota dos INDEX derivados (antes os 25 primeiros ENRICH bloqueavam INDEX).
  const enrichPlan: { job_key: string; type: string; payload: any; source_key: string }[] = [];
  const indexPlan: { job_key: string; type: string; payload: any; source_key: string }[] = [];
  for (const r of enrichRows.results) enrichPlan.push({ job_key: r.job_key, type: 'ENRICH_MOVIE', payload: JSON.parse(r.payload_json), source_key: r.job_key });
  for (const r of indexRows.results) {
    const p = JSON.parse(r.payload_json);
    if (r.collection_status !== 'complete') indexPlan.push({ job_key: r.job_key, type: 'INDEX_MOVIE', payload: p, source_key: r.job_key });
    else if (r.enrichment_status !== 'complete') indexPlan.push({ job_key: `enrich:${p.tmdb_id}:v2`, type: 'ENRICH_MOVIE', payload: p, source_key: r.job_key });
    else indexPlan.push({ job_key: `embed:${p.tmdb_id}:movie-v1`, type: 'EMBED_MOVIE', payload: p, source_key: r.job_key });
  }
  // Dedup: mesma chave derivada de dois INDEX (ou de ENRICH+INDEX) aparece 1x.
  const seen = new Set(enrichPlan.map((p) => p.type + ':' + p.job_key));
  const dedupedIndex = indexPlan.filter((p) => (seen.has(p.type + ':' + p.job_key) ? false : (seen.add(p.type + ':' + p.job_key), true)));
  const half = Math.max(1, Math.floor(cap / 2));
  const bounded = [...enrichPlan.slice(0, half), ...dedupedIndex.slice(0, cap - Math.min(half, enrichPlan.length))].slice(0, cap);
  if (dryRun) {
    const byType: Record<string, number> = {};
    for (const p of bounded) byType[p.type] = (byType[p.type] || 0) + 1;
    return { dry_run: true, eligible: bounded.length, by_type: byType, enrich_error: enrichRows.results.length, index_error: indexRows.results.length };
  }
  let requeued = 0;
  const skipped: string[] = [];
  // Avanco entre lotes: as fontes INDEX planejadas aqui sao "tocadas"
  // (updated_at=now, status preservado) para que ORDER BY updated_at ASC do
  // proximo lote alcance registros ainda nao visitados. A fonte ENRICH reativa
  // via UPDATE (ja bumpa updated_at); INDEX fonte que reativa sai de 'error'
  // da mesma forma. Derivadas que ja existem (done/running/queued) apontam a
  // fonte como visitada, drenando o cursor sem duplicar mensagens. Nada e
  // marcado 'done' sem as etapas concluidas; o toque e duravel (sobrevive a
  // reinicializacoes, sem cursor volatil).
  const touched: string[] = [];
  for (const p of bounded) {
    const reactivated = await env.MOOVIBE_LIBRARY.prepare(
      `UPDATE pipeline_jobs SET status='queued',attempts=0,last_error=NULL,available_at=CURRENT_TIMESTAMP,started_at=NULL,completed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE job_key=? AND status='error'`).bind(p.job_key).run();
    let created = false;
    if (!reactivated.meta.changes) {
      if (p.type !== 'ENRICH_MOVIE' && p.type !== 'EMBED_MOVIE') { skipped.push(p.job_key); continue; }
      const ins = await env.MOOVIBE_LIBRARY.prepare(`INSERT INTO pipeline_jobs(job_key,type,payload_json,status,available_at) VALUES(?,?,?,'queued',CURRENT_TIMESTAMP) ON CONFLICT(job_key) DO NOTHING`)
        .bind(p.job_key, p.type, JSON.stringify(p.payload)).run();
      created = Boolean(ins.meta.changes);
      if (!created) { skipped.push(p.job_key); continue; }
    }
    if (await publishJob(env, { type: p.type as any, key: p.job_key, payload: p.payload })) requeued++;
  }
  // Toque das fontes INDEX em 'error' que originaram derivados (ou que foram
  // planejadas como INDEX direto mas nao reativaram — ja tocadas pelo UPDATE
  // acima quando reativadas). Marca visita honesta: status continua 'error'
  // ate o trabalho real concluir as etapas.
  for (const p of bounded) {
    if (!p.source_key.startsWith('index:')) continue;
    if (p.source_key === p.job_key) continue; // INDEX direto ja bumpou updated_at via reativacao
    const t = await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET updated_at=CURRENT_TIMESTAMP WHERE job_key=? AND status='error'`).bind(p.source_key).run();
    if (t.meta.changes) touched.push(p.source_key);
  }
  // ENRICH fonte reativa via UPDATE (updated_at bumpado); INDEX fonte reativa
  // idem. Derivadas criadas apontam a fonte como visitada (toque acima) para
  // o cursor avanzar sem duplicar mensagens em reruns.
  log('recover_generation_backlog', { eligible: bounded.length, requeued, skipped: skipped.length, advanced: touched.length });
  return { eligible: bounded.length, requeued, skipped: skipped.length, advanced: touched.length };
}

export async function providerStatus(env: Env) {
  return providerStatusFull(env);
}
export async function providerStatusFull(env: Env) {
  const [gen, emb, stats, capacity] = await Promise.all([
    circuitState(env.MOOVIBE_LIBRARY, GENERATION_CIRCUIT),
    circuitState(env.MOOVIBE_LIBRARY, 'embedding-gemini'),
    pilotStatsToday(env.MOOVIBE_LIBRARY),
    capacityStatus(env.MOOVIBE_LIBRARY, env as any).catch(() => ({ unavailable: true }))
  ]);
  return {
    queue: await queueTransportStatus(env),
    generation: { capacity, provider: String((env as any).MOVIE_GENERATION_PROVIDER || 'groq'), model: String((env as any).MOVIE_GENERATION_MODEL || DEFAULT_GROQ_MODEL), enabled: isMovieGenerationEnabled(env as any), pilot_limit: Math.min(800,Number((env as any).MOVIE_GENERATION_PILOT_LIMIT || 3)), pilot_used_today: stats.count, pilot_attempts_today: stats.attempts, pilot_success_today: stats.success, pilot_failed_today: stats.failed, state: gen.open ? 'LIMITADO' : 'OPERACIONAL', authentication: 'not_verified_by_status_endpoint', circuit: GENERATION_CIRCUIT, circuit_unknown: gen.unknown, cooldown_until: gen.until || null, cooldown_reason: gen.reason },
    embedding: { provider: 'gemini', model: String((env as any).EMBEDDING_MODEL || 'gemini-embedding-2'), dimensions: Number((env as any).EMBEDDING_DIMENSIONS || 768), state: (emb as any).open ? 'LIMITADO' : 'OPERACIONAL', cooldown_until: (emb as any).until || null }
  };
}

// Idempotent, authenticated recovery of known fixed failures: conditional
// status='error' → 'queued' transition (never duplicates an active job), zeroed
// attempts, cleared last_error, available_at=now, a Queue message per job and —
// for FETCH — honest movie state so the film can really be processed again.
async function requeueKnownFailures(env: Env) {
  const requeued: { ENRICH_MOVIE: number; FETCH_MOVIE: number } = {
    ENRICH_MOVIE: 0,
    FETCH_MOVIE: 0
  };
  let moviesReset = 0;
  for (const rule of KNOWN_FAILURE_RULES) {
    const rows = await env.MOOVIBE_LIBRARY.prepare(`SELECT job_key,payload_json FROM pipeline_jobs WHERE status='error' AND type=? AND last_error LIKE ?`).bind(rule.type, rule.like).all<{ job_key: string; payload_json: string }>();
    for (const row of rows.results) {
      const changed = await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET status='queued',attempts=0,last_error=NULL,available_at=CURRENT_TIMESTAMP,started_at=NULL,completed_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE job_key=? AND status='error'`).bind(row.job_key).run();
      if (!changed.meta.changes) continue;
      const payload = JSON.parse(row.payload_json);
      if (rule.type === 'FETCH_MOVIE') {
        // The old lifecycle marked the movie complete before relations finished.
        const reset = await env.MOOVIBE_LIBRARY.prepare(`UPDATE movies SET collection_status='discovered',last_error=? WHERE tmdb_id=? AND collection_status='complete'`).bind(`requeued after ${rule.reason}`, Number(payload.tmdb_id)).run();
        if (reset.meta.changes) moviesReset++;
      }
      await publishJob(env, {
        type: rule.type,
        key: row.job_key,
        payload
      });
      requeued[rule.type]++;
    }
  }
  const total = requeued.ENRICH_MOVIE + requeued.FETCH_MOVIE;
  log('requeue_known_failures', {
    enrich_movie: requeued.ENRICH_MOVIE,
    fetch_movie: requeued.FETCH_MOVIE,
    movies_reset: moviesReset
  });
  return {
    requeued,
    total,
    movies_reset: moviesReset,
    known_rules: KNOWN_FAILURE_RULES.map((r) => ({
      type: r.type,
      reason: r.reason
    }))
  };
}

async function scheduleWork(env: Env) {
  log('cron_started');
  const failedStages: string[] = [];
  // Version-gated bootstrap/sync: one 1-row read per cron and zero row writes
  // while definitions are unchanged. A seed failure must not stall the cron.
  try {
    await syncDiscoverySeed(env);
  } catch (error: any) {
    failedStages.push('discovery_seed');
    log('discovery_seed_failed', {
      error: String(error?.message || error).slice(0, 300)
    });
  }
  let recovery = { stale: 0, stranded: 0 };
  try {
    recovery = await recoverJobs(env);
  } catch (error: any) {
    failedStages.push('recover_jobs');
    log('cron_stage_failed', { stage: 'recover_jobs', classification: 'infrastructure', error: String(error?.message || error).slice(0, 300) });
  }
  // Safe mode + overscan: when generation is disabled, enrichment backlog is
  // not scheduled at all (zero new paid work). Overscan defeats head-of-line
  // blocking by terminal error jobs.
  const generationEnabled = isMovieGenerationEnabled(env as any);
  const genCircuit = await circuitState(env.MOOVIBE_LIBRARY, GENERATION_CIRCUIT);
  let generationRemaining = Math.max(0, Number(env.MOVIE_GENERATION_PILOT_LIMIT || 3) - await pilotCountToday(env.MOOVIBE_LIBRARY));
  generationRemaining = Math.min(generationRemaining, await plannedCapacity(env.MOOVIBE_LIBRARY, env as any).catch(() => 0));
  const embCircuit = await circuitState(env.MOOVIBE_LIBRARY, 'embedding-gemini');
  const over = BACKLOG_OVERSCAN;
  const [collection, enrichment, embedding] = await Promise.all([
    env.MOOVIBE_LIBRARY.prepare(COLLECTION_BACKLOG_SQL).bind(COLLECTION_BACKLOG_BUDGET * over).all<any>(),
    !generationEnabled || generationRemaining <= 0 || (genCircuit as any).open ? Promise.resolve({ results: [] as any[] }) : env.MOOVIBE_LIBRARY.prepare(ENRICHMENT_BACKLOG_SQL).bind(ENRICHMENT_BACKLOG_BUDGET * over).all<any>(),
    (embCircuit as any).open ? Promise.resolve({ results: [] as any[] }) : env.MOOVIBE_LIBRARY.prepare(EMBEDDING_BACKLOG_SQL).bind(EMBEDDING_BACKLOG_BUDGET * over).all<any>()
  ]);
  // Safe mode/curto-circuito Groq: INDEX_MOVIE so agenda quando nao exige
  // geracao paga. 'discovered' sem enriquecimento aguarda fora da fila (sem
  // mensagens, sem churn de adiamento) e volta a ser elegivel no proximo cron
  // apos reativacao; ja enriquecidos seguem normalmente (embed gratuito).
  // Defesa extra: indexMovie>enrich adia com 'deferred' seguro.
  const collectionSafe = (!generationEnabled || (genCircuit as any).open)
    ? { results: collection.results.filter((movie: any) => movie.enrichment_status === 'complete') }
    : collection;
  const pending = {
    results: [
      ...collectionSafe.results.slice(0, COLLECTION_BACKLOG_BUDGET),
      ...embedding.results.slice(0, EMBEDDING_BACKLOG_BUDGET),
      ...enrichment.results.slice(0, ENRICHMENT_BACKLOG_BUDGET)
    ].slice(0, PIPELINE_BUDGET)
  };
  let pipelineQueued = 0;
  for (const movie of pending.results) {
    const needsGeneration = movie.enrichment_status !== 'complete';
    if (needsGeneration && generationRemaining <= 0) continue;
    const before = pipelineQueued;
    if (movie.collection_status === 'discovered')
      pipelineQueued += Number(
        await enqueue(env, {
          type: 'INDEX_MOVIE',
          key: `index:${movie.tmdb_id}:v1`,
          payload: { tmdb_id: movie.tmdb_id }
        })
      );
    else if (movie.enrichment_status !== 'complete')
      pipelineQueued += Number(
        await enqueue(env, {
          type: 'ENRICH_MOVIE',
          key: `enrich:${movie.tmdb_id}:v2`,
          payload: { tmdb_id: movie.tmdb_id }
        })
      );
    else if (movie.embedding_status !== 'complete')
      pipelineQueued += Number(
        await enqueue(env, {
          type: 'EMBED_MOVIE',
          key: `embed:${movie.tmdb_id}:${EMBEDDING_SCHEMA_VERSION}`,
          payload: { tmdb_id: movie.tmdb_id }
        })
      );
    if (needsGeneration && pipelineQueued > before) generationRemaining--;
  }
  const control = await readPipelineControl(env.MOOVIBE_LIBRARY);
  const pressure=await env.MOOVIBE_LIBRARY.prepare(`SELECT COUNT(*) n FROM pipeline_jobs WHERE status='queued' AND type<>'DISCOVER_QUERY'`).first<any>();
  const discoveryUseful=env.GROQ_CAPACITY_MODE==='provider' || Number(pressure?.n||0)<200;
  const [recentDue, historicalDue] = await Promise.all([control.recent_enabled && discoveryUseful ? env.MOOVIBE_LIBRARY.prepare(RECENT_DISCOVERY_DUE_SQL).bind(RECENT_DISCOVERY_BUDGET).all<{ query_id: string }>() : Promise.resolve({ results: [] as { query_id: string }[] }), control.historical_enabled && discoveryUseful ? env.MOOVIBE_LIBRARY.prepare(HISTORICAL_DISCOVERY_DUE_SQL).bind(HISTORICAL_DISCOVERY_BUDGET).all<{ query_id: string }>() : Promise.resolve({ results: [] as { query_id: string }[] })]);
  let recentDiscoveryQueued = 0,
    historicalDiscoveryQueued = 0;
  for (const q of recentDue.results)
    if (
      await enqueue(env, {
        type: 'DISCOVER_QUERY',
        key: stableDiscoveryKey(q.query_id),
        payload: { query_id: q.query_id }
      })
    )
      recentDiscoveryQueued++;
  for (const q of historicalDue.results)
    if (
      await enqueue(env, {
        type: 'DISCOVER_QUERY',
        key: stableDiscoveryKey(q.query_id),
        payload: { query_id: q.query_id }
      })
    )
      historicalDiscoveryQueued++;
  const discoveryQueued = recentDiscoveryQueued + historicalDiscoveryQueued;
  await env.MOOVIBE_LIBRARY.prepare(`INSERT INTO system_state(key,value) VALUES('last_cron_at',CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP`).run();
  log('cron_scheduling_finished', {
    pipeline_jobs: pipelineQueued,
    discovery_jobs: discoveryQueued,
    recent_discovery_jobs: recentDiscoveryQueued,
    historical_discovery_jobs: historicalDiscoveryQueued,
    recent_discovery_enabled: control.recent_enabled,
    historical_discovery_enabled: control.historical_enabled,
    pipeline_candidates: pending.results.length,
    recovered_stale: recovery.stale,
    recovered_stranded: recovery.stranded
  });
  return failedStages;
}

async function schedule(env: Env) {
  try {
    const failedStages = await scheduleWork(env);
    const transport = await queueTransportStatus(env);
    const limited = transport && ((transport.blocked_until && transport.blocked_until > new Date().toISOString().replace('T',' ').slice(0,19)) || (env.QUEUE_LOCAL_ADMISSION_ENABLED!=='false' && transport.day === new Date().toISOString().slice(0,10) && transport.estimated_operations + 3 > QUEUE_DAILY_BUDGET));
    const result = { ok: !limited && !failedStages.length, failed_stages: failedStages, scheduler: 'completed', queue: limited ? 'limited' : 'available', transport, execution_completed: false };
    await env.MOOVIBE_LIBRARY.prepare(`INSERT INTO system_state(key,value) VALUES('last_scheduler_result',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`).bind(JSON.stringify(result)).run();
    log(result.ok ? 'cron_complete' : 'cron_partial', result);
    return result;
  } catch (error) {
    log('cron_failed', { stage: 'scheduler', classification: 'infrastructure' });
    return { ok: false, scheduler: 'interrupted', stage: 'scheduler', error: 'scheduler_infrastructure_failure' };
  }
}

// Reserved static keys describe a RUNTIME window: concrete dates are computed
// on every execution and never persisted, so query ids and the discovery seed
// version stay stable regardless of the day.
const RESERVED_DISCOVERY_KEYS = ['lane', 'lookback_days', 'upcoming_days'];
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const HISTORICAL_PAGES_PER_JOB = 5;
const RECENT_PAGES_PER_JOB = 3;
const DISCOVERY_JOB_TIME_LIMIT_MS = 25_000;
const RECENT_MAX_PAGES_PER_CYCLE: Record<string, number> = {
  'recent-global-30': 10,
  'recent-global-120': 20,
  'recent-popular-30': 10,
  'upcoming-global-60': 10,
  'newest-global': 5
};
const GENRE_NAMES: Record<number, string> = {
  28: 'Action',
  12: 'Adventure',
  16: 'Animation',
  35: 'Comedy',
  80: 'Crime',
  99: 'Documentary',
  18: 'Drama',
  10751: 'Family',
  14: 'Fantasy',
  36: 'History',
  27: 'Horror',
  10402: 'Music',
  9648: 'Mystery',
  10749: 'Romance',
  878: 'Science Fiction',
  53: 'Thriller',
  10752: 'War',
  37: 'Western'
};

async function discover(env: Env, job: Job) {
  const id = String(job.payload.query_id);
  const row = await env.MOOVIBE_LIBRARY.prepare(`SELECT * FROM collection_queries WHERE query_id=? AND is_executable=1 AND status='pending'`).bind(id).first<any>();
  if (!row) return;
  const startPage = Math.max(1, Number(row.next_page) || 1);
  const stored = JSON.parse(row.params_json);
  const params: { [k: string]: unknown } = { ...stored };
  const lane = String(params.lane || '');
  const lookbackDays = Number(params.lookback_days || 0);
  const upcomingDays = Number(params.upcoming_days || 0);
  for (const key of RESERVED_DISCOVERY_KEYS) delete params[key];
  const now = new Date();
  if (upcomingDays > 0) {
    params['primary_release_date.gte'] = isoDay(now);
    params['primary_release_date.lte'] = isoDay(new Date(now.getTime() + upcomingDays * 86400000));
  } else if (lookbackDays > 0) {
    params['primary_release_date.gte'] = isoDay(new Date(now.getTime() - lookbackDays * 86400000));
    params['primary_release_date.lte'] = isoDay(now);
  }
  params.include_adult = false;
  params.include_video = false;
  const claimed = await env.MOOVIBE_LIBRARY.prepare(`UPDATE collection_queries SET status='running',last_run_at=CURRENT_TIMESTAMP,run_count=run_count+1,updated_at=CURRENT_TIMESTAMP WHERE query_id=? AND is_executable=1 AND status='pending'`).bind(id).run();
  if (!claimed.meta.changes) return;
  const recent = lane === 'recent';
  const pagesPerJob = recent ? RECENT_PAGES_PER_JOB : HISTORICAL_PAGES_PER_JOB;
  const cyclePageLimit = recent ? (RECENT_MAX_PAGES_PER_CYCLE[id] ?? 10) : 500;
  const startedAt = Date.now();
  let nextPage = startPage,
    totalPages = Math.max(1, Number(row.total_pages) || 1),
    pagesProcessed = 0,
    resultsSeen = 0,
    newMovies = 0,
    newFetchJobs = 0,
    cycleComplete = false;
  try {
    while (pagesProcessed < pagesPerJob && nextPage <= 500 && nextPage <= cyclePageLimit) {
      if (pagesProcessed > 0 && Date.now() - startedAt >= DISCOVERY_JOB_TIME_LIMIT_MS) break;
      if (pagesProcessed > 0 && !laneEnabled(await readPipelineControl(env.MOOVIBE_LIBRARY), recent ? 'recent' : 'historical')) {
        log('discovery_pause_observed', {
          query_id: id,
          lane: recent ? 'recent' : 'historical',
          next_page: nextPage
        });
        break;
      }
      const page = nextPage;
      const data = await tmdb(env, '/discover/movie', { ...params, page });
      const results = Array.isArray(data.results) ? data.results : [];
      const reportedPages = Math.max(1, Number(data.total_pages) || 1);
      if (!recent && reportedPages > 500 && page === 1) {
        await splitOversizedQuery(env, row, stored);
        cycleComplete = true;
        nextPage = 1;
        break;
      }
      totalPages = Math.min(reportedPages, 500);
      for (const item of results) {
        if (!item.id || !item.title || (!item.overview && !item.release_date)) continue;
        const existing = await env.MOOVIBE_LIBRARY.prepare(`SELECT id,collection_status FROM movies WHERE tmdb_id=?`).bind(item.id).first<any>();
        // The upsert only writes when a tracked value would actually change, so
        // re-running a query over unchanged rows costs zero row writes.
        const genreNames = Array.isArray(item.genre_ids) ? JSON.stringify(item.genre_ids.map((genreId: number) => GENRE_NAMES[genreId]).filter(Boolean)) : null;
        await env.MOOVIBE_LIBRARY.prepare(`INSERT INTO movies(tmdb_id,title,original_title,overview,release_date,release_year,original_language,popularity,vote_average,vote_count,poster_path,backdrop_path,adult,video,genres_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tmdb_id) DO UPDATE SET title=excluded.title,overview=CASE WHEN movies.overview IS NULL OR movies.overview='' THEN excluded.overview ELSE movies.overview END,release_date=excluded.release_date,release_year=excluded.release_year,original_language=excluded.original_language,popularity=excluded.popularity,vote_average=excluded.vote_average,vote_count=excluded.vote_count,poster_path=excluded.poster_path,backdrop_path=excluded.backdrop_path,genres_json=COALESCE(excluded.genres_json,movies.genres_json),updated_at=CURRENT_TIMESTAMP WHERE movies.title IS NOT excluded.title OR ((movies.overview IS NULL OR movies.overview='') AND IFNULL(excluded.overview,'')<>'') OR movies.release_date IS NOT excluded.release_date OR movies.release_year IS NOT excluded.release_year OR movies.original_language IS NOT excluded.original_language OR movies.popularity IS NOT excluded.popularity OR movies.vote_average IS NOT excluded.vote_average OR movies.vote_count IS NOT excluded.vote_count OR movies.poster_path IS NOT excluded.poster_path OR movies.backdrop_path IS NOT excluded.backdrop_path OR (excluded.genres_json IS NOT NULL AND movies.genres_json IS NOT excluded.genres_json)`)
          .bind(item.id, item.title, item.original_title, item.overview, item.release_date, Number(String(item.release_date || '').slice(0, 4)) || null, item.original_language, item.popularity, item.vote_average, item.vote_count, item.poster_path, item.backdrop_path, item.adult ? 1 : 0, item.video ? 1 : 0, genreNames)
          .run();
        const movie = existing || (await env.MOOVIBE_LIBRARY.prepare(`SELECT id,collection_status FROM movies WHERE tmdb_id=?`).bind(item.id).first<any>());
        if (!existing) newMovies++;
        // Membership refresh is throttled to at most one write per week per row.
        if (!existing) await env.MOOVIBE_LIBRARY.prepare(`INSERT OR IGNORE INTO movie_discovery_sources(movie_id,query_id) VALUES(?,?)`).bind(movie.id, id).run();
        if (
          movie.collection_status === 'discovered' &&
          (await enqueue(env, {
            type: 'INDEX_MOVIE',
            key: `index:${item.id}:v1`,
            payload: { tmdb_id: item.id }
          }))
        )
          newFetchJobs++;
      }
      pagesProcessed++;
      resultsSeen += results.length;
      nextPage = page + 1;
      if (results.length === 0 || page >= totalPages || page >= 500 || page >= cyclePageLimit) {
        cycleComplete = true;
        nextPage = 1;
        break;
      }
    }
  } catch (error) {
    // Persist only fully completed pages. The failing page remains next.
    await env.MOOVIBE_LIBRARY.prepare(`UPDATE collection_queries SET next_page=?,total_pages=?,updated_at=CURRENT_TIMESTAMP WHERE query_id=?`).bind(nextPage, totalPages, id).run();
    throw error;
  }
  const delay = cycleComplete ? (recent ? '+4 hours' : '+30 days') : '+15 minutes';
  await env.MOOVIBE_LIBRARY.prepare(`UPDATE collection_queries SET next_page=?,total_pages=?,status='pending',next_run_at=datetime('now',?),last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE query_id=?`).bind(nextPage, totalPages, delay, id).run();
  log('discovery_complete', {
    query_id: id,
    lane: recent ? 'recent' : 'historical',
    start_page: startPage,
    end_page: pagesProcessed ? (nextPage === 1 ? Math.min(startPage + pagesProcessed - 1, cyclePageLimit) : nextPage - 1) : startPage,
    pages_processed: pagesProcessed,
    results_seen: resultsSeen,
    new_movies: newMovies,
    new_fetch_jobs: newFetchJobs,
    next_page: nextPage,
    cycle_complete: cycleComplete
  });
}

async function splitOversizedQuery(env: Env, row: any, params: any) {
  const children = splitDateInterval(params['primary_release_date.gte'], params['primary_release_date.lte']);
  if (children.length !== 2) throw new Error('DISCOVERY_INTERVAL_CANNOT_SPLIT');
  const statements = children.map(([a, b], i) =>
    env.MOOVIBE_LIBRARY.prepare(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_run_at) VALUES(?,?,?,1,'pending',CURRENT_TIMESTAMP) ON CONFLICT(query_id) DO NOTHING`).bind(
      `${row.query_id}.${i + 1}`,
      `${row.label} / ${a}–${b}`,
      JSON.stringify({
        ...params,
        'primary_release_date.gte': a,
        'primary_release_date.lte': b
      })
    )
  );
  statements.push(env.MOOVIBE_LIBRARY.prepare(`UPDATE collection_queries SET is_executable=0,status='split',updated_at=CURRENT_TIMESTAMP WHERE query_id=?`).bind(row.query_id));
  await env.MOOVIBE_LIBRARY.batch(statements);
}

// Genre identity resolution. genres.name is UNIQUE while ids come from TMDb and
// from legacy imports, so a blind upsert can violate UNIQUE(genres.name) when
// the same name already exists under a different id. The name is treated as the
// canonical identity: reuse an existing row when the name exists, rename in
// place only when the name is still free, insert only genuinely new genres and
// never rewrite a PK that already has FKs pointing at it. Unresolvable
// inconsistencies are logged instead of being fixed destructively.
async function resolveGenreStatements(env: Env, movieId: number, details: any): Promise<D1PreparedStatement[]> {
  const wanted: { id: number; name: string }[] = (details.genres || []).filter((g: any) => g && g.id && g.name).map((g: any) => ({ id: Number(g.id), name: String(g.name) }));
  if (!wanted.length) return [];
  const ids = wanted.map((g) => g.id),
    names = wanted.map((g) => g.name);
  const existing = await env.MOOVIBE_LIBRARY.prepare(`SELECT id,name FROM genres WHERE id IN (${ids.map(() => '?').join(',')}) OR name IN (${names.map(() => '?').join(',')})`)
    .bind(...ids, ...names)
    .all<{ id: number; name: string }>();
  const byId = new Map(existing.results.map((r) => [Number(r.id), r.name]));
  const byName = new Map(existing.results.map((r) => [r.name, Number(r.id)]));
  const statements: D1PreparedStatement[] = [];
  const conflicts: { tmdb_id: number; name: string; canonical_id: number }[] = [];
  for (const g of wanted) {
    let canonical = g.id;
    const owner = byName.get(g.name);
    if (owner !== undefined) {
      // Same name already exists (possibly under another/legacy id): reuse it.
      canonical = owner;
      if (owner !== g.id) conflicts.push({ tmdb_id: g.id, name: g.name, canonical_id: owner });
    } else if (byId.has(g.id)) {
      // Same id with a stale name and the new name is free: guarded rename.
      statements.push(env.MOOVIBE_LIBRARY.prepare(`UPDATE genres SET name=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM genres WHERE name=?)`).bind(g.name, g.id, g.name));
      byName.set(g.name, g.id);
    } else {
      // Genuinely new genre. OR IGNORE tolerates concurrent inserts; a rare
      // FK miss on the relation below fails the batch and retries cleanly.
      statements.push(env.MOOVIBE_LIBRARY.prepare(`INSERT OR IGNORE INTO genres(id,name) VALUES(?,?)`).bind(g.id, g.name));
      byName.set(g.name, g.id);
      byId.set(g.id, g.name);
    }
    statements.push(env.MOOVIBE_LIBRARY.prepare(`INSERT OR IGNORE INTO movie_genres(movie_id,genre_id) VALUES(?,?)`).bind(movieId, canonical));
  }
  if (conflicts.length) log('genre_identity_conflict', { movie_id: movieId, conflicts });
  return statements;
}

async function replaceRelations(env: Env, movieId: number, details: any, credits: any, keywords: any) {
  const statements: D1PreparedStatement[] = await resolveGenreStatements(env, movieId, details);
  for (const c of details.production_countries || []) statements.push(env.MOOVIBE_LIBRARY.prepare(`INSERT INTO countries(iso_3166_1,name) VALUES(?,?) ON CONFLICT(iso_3166_1) DO UPDATE SET name=excluded.name`).bind(c.iso_3166_1, c.name), env.MOOVIBE_LIBRARY.prepare(`INSERT OR IGNORE INTO movie_countries(movie_id,country_code) VALUES(?,?)`).bind(movieId, c.iso_3166_1));
  for (const l of details.spoken_languages || []) statements.push(env.MOOVIBE_LIBRARY.prepare(`INSERT INTO languages(iso_639_1,name) VALUES(?,?) ON CONFLICT(iso_639_1) DO UPDATE SET name=excluded.name`).bind(l.iso_639_1, l.english_name || l.name), env.MOOVIBE_LIBRARY.prepare(`INSERT OR IGNORE INTO movie_languages(movie_id,language_code) VALUES(?,?)`).bind(movieId, l.iso_639_1));
  for (const k of keywords.keywords || []) statements.push(env.MOOVIBE_LIBRARY.prepare(`INSERT INTO keywords(id,name) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name`).bind(k.id, k.name), env.MOOVIBE_LIBRARY.prepare(`INSERT OR IGNORE INTO movie_keywords(movie_id,keyword_id) VALUES(?,?)`).bind(movieId, k.id));
  for (const p of (credits.crew || []).filter((x: any) => x.job === 'Director' || ['Directing', 'Writing', 'Camera', 'Sound'].includes(x.department)).slice(0, 30)) statements.push(env.MOOVIBE_LIBRARY.prepare(`INSERT INTO people(id,name,original_name,known_for_department) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name`).bind(p.id, p.name, p.original_name, p.known_for_department), env.MOOVIBE_LIBRARY.prepare(`INSERT OR IGNORE INTO movie_credits(movie_id,person_id,department,job,credit_order) VALUES(?,?,?,?,?)`).bind(movieId, p.id, p.department, p.job, p.order || 0));
  for (let i = 0; i < statements.length; i += 80) await env.MOOVIBE_LIBRARY.batch(statements.slice(i, i + 80));
}

async function fetchMovie(env: Env, job: Job) {
  const id = Number(job.payload.tmdb_id);
  const details = await tmdb(env, `/movie/${id}`, {
    language: 'en-US',
    append_to_response: 'credits,keywords,external_ids'
  });
  const movie = await env.MOOVIBE_LIBRARY.prepare(`SELECT id FROM movies WHERE tmdb_id=?`).bind(id).first<any>();
  if (!movie) return;
  const director = details.credits?.crew?.find((p: any) => p.job === 'Director')?.name || null;
  // 1) Persist details only — collection_status stays 'discovered' until every
  //    relation below is written, so a mid-flight failure can never look like a
  //    fully processed movie.
  await env.MOOVIBE_LIBRARY.prepare(`UPDATE movies SET title=?,original_title=?,overview=?,release_date=?,release_year=?,original_language=?,runtime=?,popularity=?,vote_average=?,vote_count=?,poster_path=?,backdrop_path=?,tagline=?,tmdb_status=?,homepage=?,imdb_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .bind(details.title, details.original_title, details.overview, details.release_date, Number(String(details.release_date || '').slice(0, 4)) || null, details.original_language, details.runtime, details.popularity, details.vote_average, details.vote_count, details.poster_path, details.backdrop_path, details.tagline, details.status, details.homepage, details.imdb_id || details.external_ids?.imdb_id, movie.id)
    .run();
  // 2) Relations: genres, countries, languages, keywords, credits. Related
  //    writes go through D1 batch (transactional); HTTP stays outside it.
  try {
    await replaceRelations(env, movie.id, details, details.credits || {}, details.keywords || {});
  } catch (error: any) {
    // Keep the failure observable on the movie; processJob writes the job's
    // last_error and retry/backoff keeps working. Nothing is marked complete.
    await env.MOOVIBE_LIBRARY.prepare(`UPDATE movies SET last_error=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .bind(String(error?.message || error).slice(0, 300), movie.id)
      .run();
    throw error;
  }
  // 3) Only now is the movie genuinely complete.
  await env.MOOVIBE_LIBRARY.prepare(`UPDATE movies SET collection_status='complete',details_fetched_at=CURRENT_TIMESTAMP,last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(movie.id).run();
  await enqueue(env, {
    type: 'ENRICH_MOVIE',
    key: `enrich:${id}:v2`,
    payload: { tmdb_id: id }
  });
  log('movie_fetched', { tmdb_id: id, director });
}

async function movieRecord(env: Env, id: number) {
  const movie = await env.MOOVIBE_LIBRARY.prepare(`SELECT m.*, COALESCE(m.genres_json,(SELECT json_group_array(g.name) FROM movie_genres mg JOIN genres g ON g.id=mg.genre_id WHERE mg.movie_id=m.id)) genres,COALESCE(m.countries_json,(SELECT json_group_array(c.name) FROM movie_countries mc JOIN countries c ON c.iso_3166_1=mc.country_code WHERE mc.movie_id=m.id)) countries,COALESCE(m.languages_json,(SELECT json_group_array(l.name) FROM movie_languages ml JOIN languages l ON l.iso_639_1=ml.language_code WHERE ml.movie_id=m.id)) languages,COALESCE(m.keywords_json,(SELECT json_group_array(k.name) FROM movie_keywords mk JOIN keywords k ON k.id=mk.keyword_id WHERE mk.movie_id=m.id)) keywords,COALESCE(m.director_name,(SELECT p.name FROM movie_credits mc JOIN people p ON p.id=mc.person_id WHERE mc.movie_id=m.id AND mc.job='Director' LIMIT 1)) director FROM movies m WHERE tmdb_id=?`).bind(id).first<any>();
  return movie;
}

async function wikipediaFallback(title: string, year: number | null) {
  for (const candidate of [year ? `${title} (${year} film)` : null, `${title} (film)`, title].filter(Boolean) as string[]) {
    const response = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(candidate)}`, {
      headers: { 'User-Agent': 'Moovibe/2.0 (film recommendation catalog)' }
    });
    if (!response.ok) continue;
    const data = await response.json<any>();
    if (data.type === 'disambiguation' || !data.extract) continue;
    return {
      text: String(data.extract).slice(0, 3500),
      url: data.content_urls?.desktop?.page || null
    };
  }
  return null;
}

const enrichmentSchema = ENRICHMENT_JSON_SCHEMA;
async function enrich(env: Env, job: Job) {
  // Cross-job mutex in existing D1 state, tied to the existing job lease.
  // A competing INDEX/ENRICH defers durably without spending a job attempt.
  // An abandoned owner becomes reclaimable through existing job recovery.
  const key = `enrichment-lock:${Number(job.payload.tmdb_id)}`;
  const token = crypto.randomUUID();
  const claim = await env.MOOVIBE_LIBRARY.prepare(`INSERT INTO system_state(key,value)
    SELECT ?,json_object('token',?,'job',job_key,'attempt',attempts,'started',started_at)
    FROM pipeline_jobs WHERE job_key=? AND status='running'
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP
    WHERE NOT EXISTS (SELECT 1 FROM pipeline_jobs j WHERE j.job_key=json_extract(system_state.value,'$.job')
      AND j.status='running' AND j.attempts=json_extract(system_state.value,'$.attempt')
      AND j.started_at=json_extract(system_state.value,'$.started'))`)
    .bind(key, token, job.key).run();
  if (!claim.meta.changes) {
    const err: any = new Error('movie enrichment already in progress');
    err.deferred = true;
    err.retryAfter = 60;
    throw err;
  }
  try { await enrichOwned(env, job, key, token); }
  finally {
    await env.MOOVIBE_LIBRARY.prepare(`DELETE FROM system_state WHERE key=? AND json_extract(value,'$.token')=?`).bind(key, token).run();
  }
}

async function enrichOwned(env: Env, job: Job, lockKey: string, lockToken: string) {
  const id = Number(job.payload.tmdb_id),
    traceId = crypto.randomUUID();
  const movie = await movieRecord(env, id);
  if (!movie) return;
  // Idempotency: a complete enrichment is never regenerated (compat with old Gemini rows).
  const existing = await env.MOOVIBE_LIBRARY.prepare(`SELECT model FROM movie_enrichments WHERE movie_id=?`).bind(movie.id).first<{ model: string }>();
  if (movie.enrichment_status === 'complete' && existing) { log('movie_enrich_skipped', { tmdb_id: id, reason: 'already_complete' }); return; }
  // Ordem das checagens (piloto = ULTIMO, so representa chamada real):
  // 1) idempotencia (gratis), 2) modo seguro (gratis, sem consumir nada),
  // 3) credencial ausente (gratis, terminal), 4) circuito aberto (gratis),
  // 5) piloto atomico (reserva = tentativa real de geracao).
  // Safe mode aqui e redundancia de defesa (processJob ja adia antes do claim).
  if (!isMovieGenerationEnabled(env as any)) {
    const err: any = new Error('movie generation disabled (MOVIE_GENERATION_ENABLED=false); awaiting admin activation');
    err.retryAfter = GENERATION_DEFER_SECONDS;
    (err as any).deferred = true;
    throw err;
  }
  const circuitKey = GENERATION_CIRCUIT;
  const assertCircuitAvailable = async () => {
    const circuit = await circuitState(env.MOOVIBE_LIBRARY, circuitKey);
    if (circuit.open) {
      const err: any = new Error(`Groq generation circuit open until ${circuit.until || 'state available'}`);
      err.retryAfter = circuit.until ? Math.max(60, Math.ceil((Date.parse(circuit.until) - Date.now()) / 1000)) : 600;
      err.deferred = true;
      throw err;
    }
  };
  await assertCircuitAvailable();
  const provider = createMovieGenerationProvider(env);
  provider.setLocalAdmissionEnabled(env.GROQ_CAPACITY_MODE!=='provider');
  const pilotLimit = Number(env.MOVIE_GENERATION_PILOT_LIMIT || 3);
  // One atomic slot per real HTTP, including the bounded internal retry.
  let reservation: { day: string; tokens: number } | null = null;
  provider.setTelemetryReporter(async (event) => {
    if (reservation) await recordCapacity(env.MOOVIBE_LIBRARY, reservation, event);
  });
  provider.setAttemptBudget(async (tokens) => {
    await assertCircuitAvailable();
    reservation = await reserveCapacity(env.MOOVIBE_LIBRARY, env as any, tokens, Date.now(), 'background');
    return pilotConsume(env.MOOVIBE_LIBRARY, pilotLimit);
  });
  provider.setAttemptReporter((outcome) => pilotTally(env.MOOVIBE_LIBRARY, outcome));
  provider.setCooldownReporter(async (seconds, reason) => {
    await openCircuit(env.MOOVIBE_LIBRARY, circuitKey, seconds, reason);
  });
  const sparse = String(movie.overview || '').trim().length < 80;
  const wiki = sparse ? await wikipediaFallback(movie.title, movie.release_year) : null;
  const context = moviePrompt(movie, wiki);
  const system = MOVIE_SYSTEM,
    started = Date.now();
  let result;
  try {
    result = await provider.generateJson({
      system,
      prompt: context,
      schema: enrichmentSchema
    });
    const v = validateEnrichment(result.data);
    if (!v.ok) throw new Error(`INVALID_GENERATION_OUTPUT ${v.error}`);
    // A concurrent 429 may have opened the circuit after our admission.
    // Never clear that cooldown on success; expired circuits already allow work.
    await audit(env, {
      request_id: traceId,
      timestamp: new Date().toISOString(),
      stage: 'movie_enrichment',
      model: result.model,
      provider: result.provider,
      input: context,
      system_prompt: system,
      output: result.data,
      duration_ms: Date.now() - started,
      success: true,
      status: 'complete'
    });
  } catch (error: any) {
    // Pre-network circuit/pilot deferrals are not provider failures.
    if (error?.deferred && error?.status !== 429) throw error;
    // Attempt outcomes are recorded once by GroqClient; never refund HTTPs.
    await audit(env, {
      request_id: traceId,
      timestamp: new Date().toISOString(),
      stage: 'movie_enrichment',
      provider: provider.name,
      input: context,
      system_prompt: system,
      duration_ms: Date.now() - started,
      success: false,
      status: 'error',
      error: String(error?.message || error)
    });
    // Coordinated cooldown: quota/rate-limit opens the circuit so the next
    // jobs defer instead of storming the provider.
    const classified = classifyProviderError(error);
    if (classified.code === 'QUOTA_EXHAUSTED' || classified.code === 'RATE_LIMITED') {
      await openCircuit(env.MOOVIBE_LIBRARY, circuitKey, classified.retryAfterSeconds || 600, classified.message.slice(0, 200));
    }
    if (classified.code === 'INVALID_CREDENTIAL' || classified.code === 'INSUFFICIENT_CREDITS' || classified.code === 'INVALID_REQUEST') {
      await openCircuit(env.MOOVIBE_LIBRARY, circuitKey, 43200, classified.message.slice(0, 200));
    }
    throw error;
  }
  const e = result.data as any;
  const saved = await env.MOOVIBE_LIBRARY.batch([
    env.MOOVIBE_LIBRARY.prepare(`INSERT INTO movie_enrichments(movie_id,moods_json,themes_json,atmosphere_json,visual_style_json,pace,emotional_valence,energy,intimacy,surrealism,darkness,humor,romanticism,narrative_density,melancholy_level,tension_level,confidence,model,schema_version,source_context,provenance_json) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM system_state WHERE key=? AND json_extract(value,'$.token')=?) ON CONFLICT(movie_id) DO UPDATE SET moods_json=excluded.moods_json,themes_json=excluded.themes_json,atmosphere_json=excluded.atmosphere_json,visual_style_json=excluded.visual_style_json,pace=excluded.pace,emotional_valence=excluded.emotional_valence,energy=excluded.energy,intimacy=excluded.intimacy,surrealism=excluded.surrealism,darkness=excluded.darkness,humor=excluded.humor,romanticism=excluded.romanticism,narrative_density=excluded.narrative_density,melancholy_level=excluded.melancholy_level,tension_level=excluded.tension_level,confidence=excluded.confidence,model=excluded.model,source_context=excluded.source_context,provenance_json=excluded.provenance_json,updated_at=CURRENT_TIMESTAMP`)
    .bind(movie.id, JSON.stringify(e.moods), JSON.stringify(e.themes), JSON.stringify(e.atmosphere), JSON.stringify(e.visual_style), e.pace, e.emotional_valence, e.energy, e.intimacy, e.surrealism, e.darkness, e.humor, e.romanticism, e.narrative_density, e.melancholy_level, e.tension_level, e.confidence, result.model, 'style-v2', context, JSON.stringify({ provider: result.provider, wiki: wiki ? ['tmdb', { source: 'wikipedia', url: wiki.url }] : ['tmdb'] }), lockKey, lockToken),
    env.MOOVIBE_LIBRARY.prepare(`UPDATE movies SET enrichment_status='complete',enriched_at=CURRENT_TIMESTAMP,embedding_status='pending',last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND EXISTS (SELECT 1 FROM system_state WHERE key=? AND json_extract(value,'$.token')=?)`).bind(movie.id, lockKey, lockToken)
  ]);
  if (!saved[0].meta.changes) {
    const err: any = new Error('movie enrichment ownership changed before persistence');
    err.deferred = true;
    err.retryAfter = 60;
    throw err;
  }

  if (!job.payload.inline)
    await enqueue(env, {
      type: 'EMBED_MOVIE',
      key: `embed:${id}:${EMBEDDING_SCHEMA_VERSION}`,
      payload: { tmdb_id: id }
    });
  log('movie_enriched', { tmdb_id: id, model: result.model });
}

async function indexMovie(env: Env, job: Job) {
  const id = Number(job.payload.tmdb_id);
  let movie = await movieRecord(env, id);
  if (!movie) return;
  if (movie.enrichment_status !== 'complete') await enrich(env, { ...job, payload: { ...job.payload, inline: true } });
  movie = await movieRecord(env, id);
  if (movie.embedding_status !== 'complete') await embed(env, job);
  await env.MOOVIBE_LIBRARY.prepare(`UPDATE movies SET collection_status='complete',last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE tmdb_id=?`).bind(id).run();
}

async function embed(env: Env, job: Job) {
  // Cross-job mutex in existing D1 state, tied to the existing job lease.
  // A competing INDEX/EMBED defers durably without spending a job attempt.
  // An abandoned owner becomes reclaimable through existing job recovery.
  const key = `embedding-lock:${Number(job.payload.tmdb_id)}`;
  const token = crypto.randomUUID();
  const claim = await env.MOOVIBE_LIBRARY.prepare(`INSERT INTO system_state(key,value)
    SELECT ?,json_object('token',?,'job',job_key,'attempt',attempts,'started',started_at)
    FROM pipeline_jobs WHERE job_key=? AND status='running'
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP
    WHERE NOT EXISTS (SELECT 1 FROM pipeline_jobs j WHERE j.job_key=json_extract(system_state.value,'$.job')
      AND j.status='running' AND j.attempts=json_extract(system_state.value,'$.attempt')
      AND j.started_at=json_extract(system_state.value,'$.started'))`)
    .bind(key, token, job.key).run();
  if (!claim.meta.changes) {
    const err: any = new Error('movie embedding already in progress');
    err.deferred = true;
    err.retryAfter = 60;
    throw err;
  }
  try { await embedOwned(env, job); }
  finally {
    await env.MOOVIBE_LIBRARY.prepare(`DELETE FROM system_state WHERE key=? AND json_extract(value,'$.token')=?`).bind(key, token).run();
  }
}

async function embedOwned(env: Env, job: Job) {
  const id = Number(job.payload.tmdb_id),
    traceId = crypto.randomUUID();
  const movie = await movieRecord(env, id);
  if (!movie) return;
  const er = await env.MOOVIBE_LIBRARY.prepare(`SELECT * FROM movie_enrichments WHERE movie_id=?`).bind(movie.id).first<any>();
  if (!er) throw new Error('Movie has no enrichment');
  movie.enrichment = {
    moods: er.moods_json,
    themes: er.themes_json,
    atmosphere: er.atmosphere_json,
    visual_style: er.visual_style_json,
    ...er
  };
  const document = buildMovieDocument(movie);
  const bytes = new TextEncoder().encode(document);
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const model = env.EMBEDDING_MODEL || 'gemini-embedding-2',
    dimensions = Number(env.EMBEDDING_DIMENSIONS || 768),
    started = Date.now();
  // Idempotency: same document hash + same model/dims never re-embeds.
  if (movie.embedding_status === 'complete' && movie.semantic_document_hash === digest && movie.embedding_model === model && Number(movie.embedding_dimensions) === dimensions) {
    log('movie_embed_skipped', { tmdb_id: id, reason: 'already_embedded' });
    return;
  }
  // Separate Gemini-embedding circuit: enrichment (Groq) keeps flowing.
  const embCircuit = await circuitState(env.MOOVIBE_LIBRARY, 'embedding-gemini');
  if (embCircuit.open) { const e: any = new Error(`gemini embedding circuit open until ${embCircuit.until}`); e.retryAfter = 600; throw e; }
  let values: number[];
  try {
    values = await new GeminiClient(env.GEMINI_API_KEY, null, { maxAttempts: 1 }).embed(document, {
      model,
      dimensions
    });
    await closeCircuit(env.MOOVIBE_LIBRARY, 'embedding-gemini');
    await audit(env, {
      request_id: traceId,
      timestamp: new Date().toISOString(),
      stage: 'movie_embedding',
      model,
      provider: 'gemini',
      input: document,
      input_hash: digest,
      dimensions,
      duration_ms: Date.now() - started,
      success: true,
      status: 'complete'
    });
  } catch (error: any) {
    await audit(env, {
      request_id: traceId,
      timestamp: new Date().toISOString(),
      stage: 'movie_embedding',
      model,
      provider: 'gemini',
      input: document,
      input_hash: digest,
      dimensions,
      duration_ms: Date.now() - started,
      success: false,
      status: 'error',
      error: String(error?.message || error)
    });
    const c = classifyProviderError(error);
    if (c.code === 'QUOTA_EXHAUSTED' || c.code === 'RATE_LIMITED') await openCircuit(env.MOOVIBE_LIBRARY, 'embedding-gemini', c.retryAfterSeconds || 600, c.message.slice(0, 200));
    if (c.code === 'INVALID_CREDENTIAL') await openCircuit(env.MOOVIBE_LIBRARY, 'embedding-gemini', 43200, c.message.slice(0, 200));
    throw error;
  }
  await env.MOVIE_VECTORS.upsert([
    {
      id: String(id),
      values,
      metadata: {
        year: movie.release_year || 0,
        language: movie.original_language || '',
        schema: env.EMBEDDING_SCHEMA_VERSION || EMBEDDING_SCHEMA_VERSION
      }
    }
  ]);
  await env.MOOVIBE_LIBRARY.prepare(`UPDATE movies SET collection_status=CASE WHEN details_fetched_at IS NOT NULL THEN 'complete' ELSE collection_status END,embedding_status='complete',embedding_model=?,embedding_dimensions=?,embedding_schema_version=?,semantic_document_hash=?,embedded_at=CURRENT_TIMESTAMP,last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .bind(model, dimensions, env.EMBEDDING_SCHEMA_VERSION || EMBEDDING_SCHEMA_VERSION, digest, movie.id)
    .run();
  log('movie_embedded', { tmdb_id: id, model, dimensions });
}

type JobOutcome = { retry: boolean; delaySeconds?: number; deferred?: boolean };
export const GENERATION_DEFERRED = 'GENERATION_DEFERRED';
// Cooldown padrao do adiamento administrativo (12h): curta o bastante para
// reativacao no mesmo dia, longa o bastante para nao gerar churn de fila.
const GENERATION_DEFER_SECONDS = 43200;
async function processJob(env: Env, job: Job): Promise<JobOutcome> {
  if (job.type === 'DISCOVER_QUERY') {
    const lane = await queryDiscoveryLane(env.MOOVIBE_LIBRARY, String(job.payload.query_id));
    if (lane && !laneEnabled(await readPipelineControl(env.MOOVIBE_LIBRARY), lane)) {
      await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET status='paused',last_error=NULL,available_at=NULL,started_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE job_key=? AND status='queued'`).bind(job.key).run();
      log('discovery_job_paused', {
        job_key: job.key,
        query_id: String(job.payload.query_id),
        lane
      });
      return { retry: false };
    }
  }
  // Adiamento administrativo (modo seguro / piloto esgotado): tem semantica
  // propria e NAO consome tentativa. Ocorre ANTES do claim (attempts+1), sem
  // marcar erro: job volta a 'queued' com cooldown longo, mesmos attempts,
  // retomavel apos ativacao. O UPDATE exige claimability (available_at
  // vencido): redelivery precoce/duplicata nao estende o cooldown nem degrada
  // o job — D1 e a unica fonte de verdade do agendamento.
  if (job.type === 'ENRICH_MOVIE' && !isMovieGenerationEnabled(env as any)) {
    const deferred = await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET status='queued',last_error=?,available_at=datetime('now',?),updated_at=CURRENT_TIMESTAMP WHERE job_key=? AND status='queued' AND (available_at IS NULL OR available_at<=CURRENT_TIMESTAMP)`)
      .bind(`[${GENERATION_DEFERRED}] movie generation disabled; awaiting admin activation`, `+${GENERATION_DEFER_SECONDS} seconds`, job.key).run();
    if (deferred.meta.changes) {
      log('job_deferred', { job_key: job.key, type: job.type, reason: 'generation_disabled' });
      return { retry: true, delaySeconds: GENERATION_DEFER_SECONDS, deferred: true };
    }
    // Mensagem cedo/duplicata ou job sob outro dono: nada a fazer; o outbox do
    // cron reenvia quando available_at vencer.
    return { retry: false };
  }
  const claim = await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET status='running',attempts=attempts+1,started_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE job_key=? AND status='queued' AND (available_at IS NULL OR available_at<=CURRENT_TIMESTAMP)`).bind(job.key).run();
  if (!claim.meta.changes) return { retry: false };
  const state = await env.MOOVIBE_LIBRARY.prepare(`SELECT attempts FROM pipeline_jobs WHERE job_key=?`).bind(job.key).first<{ attempts: number }>();
  const attempt = Number(state?.attempts || 1);
  log('job_started', { job_key: job.key, type: job.type, attempt });
  try {
    if (job.type === 'DISCOVER_QUERY') await discover(env, job);
    else if (job.type === 'INDEX_MOVIE') await indexMovie(env, job);
    else if (job.type === 'FETCH_MOVIE' || job.type === 'REFRESH_MOVIE') await fetchMovie(env, job);
    else if (job.type === 'ENRICH_MOVIE') await enrich(env, job);
    else await embed(env, job);
    await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET status='done',completed_at=CURRENT_TIMESTAMP,last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE job_key=?`).bind(job.key).run();
    log('job_completed', { job_key: job.key, type: job.type, attempt });
    return { retry: false };
  } catch (error: any) {
    // Adiamento administrativo vindo de enrich() (piloto esgotado ou defesa
    // de modo seguro): reverte o claim (attempts-1), mantem 'queued' com
    // cooldown longo, sem erro permanente. Repetivel sem degradar o job.
    if ((error as any)?.deferred === true) {
      const msg = `[${GENERATION_DEFERRED}] ` + String(error?.message || error).slice(0, 900);
      const delay = Number(error?.retryAfter) || 43200;
      await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET status='queued',attempts=MAX(0,attempts-1),last_error=?,available_at=datetime('now',?),started_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE job_key=?`)
        .bind(msg, `+${delay} seconds`, job.key).run();
      log('job_deferred', { job_key: job.key, type: job.type, attempt, error: msg.slice(0, 300) });
      return { retry: true, delaySeconds: delay, deferred: true };
    }
    const classified = classifyProviderError(error);
    const message = `[${classified.code}] ` + String(error?.message || error).slice(0, 900);
    // Terminal provider states never retry at job level: they wait for admin/circuit.
    const terminal = classified.code === 'INVALID_CREDENTIAL' || classified.code === 'INSUFFICIENT_CREDITS' || classified.code === 'INVALID_GENERATION_OUTPUT' || classified.code === 'INVALID_REQUEST';
    const retry = !terminal && shouldRetry(attempt) && (classified.retryable || classified.code === 'UNKNOWN');
    const requestedDelay = retryDelaySeconds(attempt, (error instanceof RetryableError ? error.retryAfter : 0) || classified.retryAfterSeconds || 0);
    const delay = classified.code === 'QUOTA_EXHAUSTED' ? Math.max(requestedDelay, 3600) : requestedDelay;
    await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET status=?,last_error=?,available_at=datetime('now',?),updated_at=CURRENT_TIMESTAMP WHERE job_key=?`)
      .bind(retry ? 'queued' : 'error', message, `+${delay} seconds`, job.key)
      .run();
    if (job.type === 'DISCOVER_QUERY') await env.MOOVIBE_LIBRARY.prepare(`UPDATE collection_queries SET status='pending',last_error=?,updated_at=CURRENT_TIMESTAMP WHERE query_id=? AND is_executable=1`).bind(message, String(job.payload.query_id)).run();
    log(retry ? 'job_retry' : 'job_error', {
      provider: error?.provider || (job.type === 'ENRICH_MOVIE' ? 'groq' : undefined),
      job_key: job.key,
      type: job.type,
      attempt,
      error: message.slice(0, 300)
    });
    return retry ? { retry: true, delaySeconds: delay } : { retry: false };
  }
}

async function processDirectFallback(env: Env) {
  if (env.QUEUE_DIRECT_FALLBACK_ENABLED === 'false') return { processed: false, reason: 'disabled' };
  const row = await env.MOOVIBE_LIBRARY.prepare(`SELECT job_key,type,payload_json FROM pipeline_jobs
    WHERE status='queued' AND (available_at IS NULL OR available_at<=CURRENT_TIMESTAMP)
    ORDER BY CASE type WHEN 'EMBED_MOVIE' THEN 0 WHEN 'ENRICH_MOVIE' THEN 1 WHEN 'INDEX_MOVIE' THEN 2 WHEN 'FETCH_MOVIE' THEN 3 ELSE 4 END,updated_at
    LIMIT 1`).first<any>();
  if (!row) return { processed: false, reason: 'empty' };
  const outcome=await processJob(env,{key:row.job_key,type:row.type,payload:JSON.parse(row.payload_json)} as Job);
  log('cron_direct_fallback',{job_key:row.job_key,type:row.type,retry:outcome.retry,deferred:outcome.deferred||false});
  return {processed:true,job_key:row.job_key,type:row.type,outcome};
}

async function health(env: Env) {
  const counts = await env.MOOVIBE_LIBRARY.prepare(`SELECT COUNT(*) movies,SUM(enrichment_status='complete') enriched,SUM(embedding_status='complete') embedded FROM movies`).first();
  const jobs = await env.MOOVIBE_LIBRARY.prepare(`SELECT status,COUNT(*) count FROM pipeline_jobs GROUP BY status`).all();
  const state = await env.MOOVIBE_LIBRARY.prepare(`SELECT key,value,updated_at FROM system_state`).all();
  return { ok: true, counts, jobs: jobs.results, state: state.results, queue: await queueTransportStatus(env) };
}

const backlogCache = new WeakMap<object, { at: number; value: any }>();
async function pipelineBacklog(env: Env) {
  const cached = backlogCache.get(env.MOOVIBE_LIBRARY as object);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  const value = await env.MOOVIBE_LIBRARY.prepare(`SELECT COUNT(*) total,COALESCE(SUM(collection_status<>'complete'),0) awaiting_collection,COALESCE(SUM(collection_status='complete' AND enrichment_status<>'complete'),0) awaiting_enrichment,COALESCE(SUM(collection_status='complete' AND enrichment_status='complete' AND embedding_status<>'complete'),0) awaiting_embedding,COALESCE(SUM(embedding_status='complete'),0) vectorized,COALESCE(SUM(collection_status='error' OR enrichment_status='error' OR embedding_status='error'),0) blocked_errors FROM movies`).first<any>();
  backlogCache.set(env.MOOVIBE_LIBRARY as object, { at: Date.now(), value });
  return value;
}
async function pipelineControlStatus(env: Env) {
  const [control, backlog, activity, jobs, cron] = await Promise.all([
    readPipelineControl(env.MOOVIBE_LIBRARY),
    pipelineBacklog(env),
    env.MOOVIBE_LIBRARY.prepare(`SELECT MAX(created_at) last_discovery_at,MAX(details_fetched_at) last_details_at,MAX(enriched_at) last_enriched_at,MAX(embedded_at) last_embedded_at FROM movies`).first<any>(),
    env.MOOVIBE_LIBRARY.prepare(`SELECT MAX(CASE WHEN status='done' THEN completed_at END) last_job_completed_at,MAX(started_at) last_job_started_at,COALESCE(SUM(status='queued'),0) queued,COALESCE(SUM(status='running'),0) running,COALESCE(SUM(status='paused'),0) paused,COALESCE(SUM(status='error'),0) errors FROM pipeline_jobs`).first<any>(),
    env.MOOVIBE_LIBRARY.prepare(`SELECT value,updated_at FROM system_state WHERE key='last_cron_at'`).first<any>()
  ]);
  return {
    control,
    throughput: await throughputStatus(env.MOOVIBE_LIBRARY,env as any),
    backlog: {
      total: Number(backlog?.total) || 0,
      awaiting_collection: Number(backlog?.awaiting_collection) || 0,
      awaiting_enrichment: Number(backlog?.awaiting_enrichment) || 0,
      awaiting_embedding: Number(backlog?.awaiting_embedding) || 0,
      vectorized: Number(backlog?.vectorized) || 0,
      blocked_errors: Number(backlog?.blocked_errors) || 0
    },
    activity: {
      last_discovery_at: activity?.last_discovery_at || null,
      last_details_at: activity?.last_details_at || null,
      last_enriched_at: activity?.last_enriched_at || null,
      last_embedded_at: activity?.last_embedded_at || null,
      last_job_completed_at: jobs?.last_job_completed_at || null,
      last_job_started_at: jobs?.last_job_started_at || null
    },
    jobs: { queued: Number(jobs?.queued) || 0, running: Number(jobs?.running) || 0, paused: Number(jobs?.paused) || 0, errors: Number(jobs?.errors) || 0 },
    health: { worker: 'RESPONDING', checked_at: new Date().toISOString(), last_cron_completed_at: cron?.value || cron?.updated_at || null },
    resume_timing: 'next_cron',
    budgets: {
      recent: RECENT_DISCOVERY_BUDGET,
      historical: HISTORICAL_DISCOVERY_BUDGET,
      pipeline: PIPELINE_BUDGET
    }
  };
}

export default {
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil((async()=>{
      if(new Date().getUTCMinutes()%15===0)await schedule(env);else await recoverJobs(env);
      await processDirectFallback(env);
    })().catch((error: any) => log('cron_failed', { stage: 'scheduler', classification: 'critical', error: String(error?.message || error).slice(0, 300) })));
  },
  async queue(batch: MessageBatch<Job>, env: Env) {
    // Sem head-of-line blocking: o lote processa em paralelo e cada mensagem
    // tem isolamento de erro proprio — uma excecao inesperada retrya apenas a
    // sua mensagem e nunca derruba o batch inteiro para as demais.
    await Promise.all(batch.messages.map(async (message) => {
      try {
        const owner=await env.MOOVIBE_LIBRARY.prepare(`SELECT queue_publication_token FROM pipeline_jobs WHERE job_key=? AND status='queued'`).bind(message.body.key).first<any>();
        if(owner?.queue_publication_token && owner.queue_publication_token!==message.body.publicationToken) {message.ack();return;}
        // Only the owning delivery may release a current publication lease.
        await env.MOOVIBE_LIBRARY.prepare(`UPDATE pipeline_jobs SET publication_state='delivered',queue_lease_until=NULL,queue_publication_token=NULL WHERE job_key=? AND status='queued' AND (queue_publication_token IS NULL OR queue_publication_token=?)`).bind(message.body.key,message.body.publicationToken||null).run();
        const outcome = await processJob(env, message.body);
        // Adiamento administrativo (modo seguro / piloto esgotado) e durvel em
        // D1: a mensagem e reconhecida sem consumir entregas da fila, e o
        // outbox do cron a reenvia quando available_at vencer. Assim o job
        // nunca cai em DLQ por aguardar ativacao do administrador.
        // Retry/defer is already persisted. Cron publishes only when due;
        // no Queue retries or repeated quota polling while waiting.
        message.ack();
      } catch (error: any) {
        log('queue_message_failed', { job_key: message.body?.key, type: message.body?.type, error: String(error?.message || error).slice(0, 300) });
        message.retry();
      }
    }));
  },
  // Runtime validation below constrains the only accepted body field.
  // @ts-ignore catch() widens the generic JSON result to an empty-object union.
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    const admin = () => Boolean(env.ADMIN_TOKEN && request.headers.get('authorization') === `Bearer ${env.ADMIN_TOKEN}`);
    if (url.pathname === '/health') return json({ ok: true, service: 'moovibe-pipeline' });
    if (url.pathname === '/internal/recommendation-generation')
      return handleRecommendationGeneration(request, env as any);
    if (url.pathname === '/admin/gemini-health') {
      if (!admin()) return json({ error: 'unauthorized' }, 401);
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
      const result = await runGeminiHealth(env.GEMINI_API_KEY, {
        embeddingModel: env.EMBEDDING_MODEL || 'gemini-embedding-2',
        dimensions: Number(env.EMBEDDING_DIMENSIONS || 768)
      });
      return json({
        service: 'worker',
        project_label: env.GEMINI_PROJECT_LABEL || 'Moovibe Pipeline',
        quota_remaining: 'unavailable',
        ...result
      });
    }
    if (url.pathname === '/admin/gemini-validate') {
      if (!admin()) return json({ error: 'unauthorized' }, 401);
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
      if (Number(request.headers.get('content-length') || 0) > 8192) return json({ error: 'payload_too_large' }, 413);
      const body: { api_key?: string } = await request.json<{ api_key?: string }>().catch(() => ({}));
      const candidate = String(body.api_key || '');
      if (candidate.length < 20 || candidate.length > 512) return json({ error: 'invalid_candidate' }, 422);
      const result = await runGeminiHealth(candidate, {
        embeddingModel: env.EMBEDDING_MODEL || 'gemini-embedding-2',
        dimensions: Number(env.EMBEDDING_DIMENSIONS || 768)
      });
      return json({ service: 'worker', ...result });
    }
    if (url.pathname === '/admin/failures') {
      if (!admin()) return json({error:'unauthorized'},401);
      if (request.method==='GET') return json(url.searchParams.has('batch') ? await recoveryProgress(env.MOOVIBE_LIBRARY,url.searchParams.get('batch')!) : await diagnoseFailures(env.MOOVIBE_LIBRARY,url.searchParams.get('filter')||'',Number(url.searchParams.get('limit'))||25));
      if(request.method!=='POST') return json({error:'method_not_allowed'},405);
      const body:any=await request.json().catch(()=>({}));
      if(body.confirm!==true || !Array.isArray(body.keys) || body.keys.length>50 || !body.keys.length) return json({error:'confirmed_bounded_batch_required'},422);
      try {return json(await recoverFailures(env.MOOVIBE_LIBRARY,body.keys));}
      catch {return json({error:'recovery_failed'},503);}
    }
    if (url.pathname === '/admin/status') {
      if (!admin()) return json({ error: 'unauthorized' }, 401);
      return json(await health(env));
    }
    if (url.pathname === '/admin/pipeline-control') {
      if (!admin()) return json({ error: 'unauthorized' }, 401);
      if (request.method === 'GET') {
        try {
          return json(await pipelineControlStatus(env));
        } catch (error: any) {
          log('pipeline_control_read_failed', { classification: 'd1', error: String(error?.message || error).slice(0, 300) });
          return json({ error: 'pipeline_control_d1_failure' }, 503);
        }
      }
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
      if (Number(request.headers.get('content-length') || 0) > 1024) return json({ error: 'payload_too_large' }, 413);
      const body: Record<string, unknown> = await request.json<Record<string, unknown>>().catch(() => ({}));
      const keys = Object.keys(body);
      const allowed = new Set(['historical_enabled', 'recent_enabled']);
      if (keys.length < 1 || keys.some((key) => !allowed.has(key)) || keys.some((key) => typeof body[key] !== 'boolean')) return json({ error: 'invalid_control_payload' }, 422);
      try {
        const result = await updatePipelineControl(env.MOOVIBE_LIBRARY, body as { historical_enabled?: boolean; recent_enabled?: boolean }, 'control-room');
        log('pipeline_control_changed', {
          changed: result.changed,
          previous: result.previous,
          requested: body,
          confirmed: result.control,
          origin: 'admin',
          success: true
        });
        return json({ ...(await pipelineControlStatus(env)), changed: result.changed });
      } catch (error: any) {
        log('pipeline_control_change_failed', {
          requested: body,
          origin: 'admin',
          success: false,
          error: String(error?.message || error).slice(0, 300)
        });
        return json({ error: 'pipeline_control_d1_failure' }, 503);
      }
    }
    if (url.pathname === '/admin/run') {
      if (!admin()) return json({ error: 'unauthorized' }, 401);
      const result = await schedule(env);
      return json(result, result.ok ? 200 : 503);
    }
    if (url.pathname === '/admin/seed') {
      if (!admin()) return json({ error: 'unauthorized' }, 401);
      return json(await syncDiscoverySeed(env, true));
    }
    if (url.pathname === '/admin/requeue-known-failures') {
      if (!admin()) return json({ error: 'unauthorized' }, 401);
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
      return json(await requeueKnownFailures(env));
    }
    if (url.pathname === '/admin/providers') {
      if (!admin()) return json({ error: 'unauthorized' }, 401);
      return json(await providerStatus(env));
    }
    if (url.pathname === '/admin/recover-generation') {
      if (!admin()) return json({ error: 'unauthorized' }, 401);
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
      const body: any = await request.json().catch(() => ({}));
      return json(await recoverGenerationBacklog(env, Number(body?.limit) || 25, Boolean(body?.dry_run)));
    }
    return json({ service: 'moovibe-pipeline', ok: true });
  }
};

export { pilotConsume as __testPilotConsume };
export { enqueue, processJob, schedule, seedQueries, discover, fetchMovie, indexMovie, replaceRelations, requeueKnownFailures, splitOversizedQuery, pipelineControlStatus };
