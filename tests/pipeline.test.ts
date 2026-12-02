import {beforeEach,describe,expect,it,vi} from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';

vi.mock('../workers/pipeline/src/generation-factory', async (importOriginal) => {
  const factory: any = await importOriginal();
  const { GroqClient } = await import('../workers/pipeline/src/groq-client');
  return { ...factory, createMovieGenerationProvider: () => new GroqClient('test', 'openai/gpt-oss-120b', async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ moods: ['calm'], themes: ['memory'], atmosphere: ['warm'], pace: 'medium', visual_style: ['natural'], emotional_valence: .5, energy: .5, intimacy: .5, surrealism: .1, darkness: .1, humor: .2, romanticism: .2, narrative_density: .5, melancholy_level: .2, tension_level: .2, confidence: .9 }) } }]
  })), 2048, {estimateTokens:(bodyBytes:number,outputTokens:number)=>Math.ceil(bodyBytes*.5)+outputTokens+512}) };
});
vi.mock('../functions/_lib/gemini.js',()=>({
  RetryableError:class RetryableError extends Error {retryAfter:number;constructor(message:string,retryAfter=0){super(message);this.retryAfter=retryAfter;}},
  GeminiClient:class {async generateJson(){return {model:'test-model',data:{moods:['calm'],themes:['memory'],atmosphere:['warm'],pace:'medium',visual_style:['natural'],emotional_valence:.5,energy:.5,intimacy:.5,surrealism:.1,darkness:.1,humor:.2,romanticism:.2,narrative_density:.5,melancholy_level:.2,tension_level:.2,confidence:.9}};} async embed(){return Array(768).fill(0.01);}}
}));

import pipelineWorker,{processJob,schedule,seedQueries,discover,replaceRelations,requeueKnownFailures} from '../workers/pipeline/src/index.js';
import {discoveryQueries} from '../workers/pipeline/src/queries.js';
import {COLLECTION_BACKLOG_BUDGET,EMBEDDING_BACKLOG_BUDGET,ENRICHMENT_BACKLOG_BUDGET,HISTORICAL_DISCOVERY_BUDGET,HISTORICAL_DISCOVERY_DUE_SQL,MOVIE_BACKLOG_SQL,PIPELINE_BUDGET,RECENT_DISCOVERY_BUDGET,RECENT_DISCOVERY_DUE_SQL,STALE_JOBS_SQL,stableDiscoveryKey} from '../workers/pipeline/src/job-policy.js';
import {readPipelineControl,updatePipelineControl} from '../workers/pipeline/src/pipeline-control.js';

class Statement {
  values:any[]=[];
  constructor(private db:Database.Database,private sql:string){}
  bind(...values:any[]){this.values=values;return this;}
  async run(){const r=this.db.prepare(this.sql).run(...this.values);return {meta:{changes:r.changes}};}
  async all<T>(){return {results:this.db.prepare(this.sql).all(...this.values) as T[]};}
  async first<T>(){return this.db.prepare(this.sql).get(...this.values) as T|null;}
}
const makeEnv=(db:Database.Database)=>{
  const sent:any[]=[];
  const env:any={MOOVIBE_LIBRARY:{prepare:(sql:string)=>new Statement(db,sql),batch:async(xs:Statement[])=>Promise.all(xs.map(x=>x.run()))},PIPELINE_QUEUE:{send:async(j:any)=>{const {publicationToken,...job}=j;sent.push(job);}},MOVIE_VECTORS:{upsert:vi.fn()},GEMINI_API_KEY:'x',XAI_API_KEY:'x',TMDB_API_KEY:'x',EMBEDDING_MODEL:'gemini-embedding-2',EMBEDDING_DIMENSIONS:'768',EMBEDDING_SCHEMA_VERSION:'movie-v1',MOVIE_GENERATION_PROVIDER:'groq',MOVIE_GENERATION_MODEL:'openai/gpt-oss-120b',MOVIE_GENERATION_ENABLED:'true',MOVIE_GENERATION_PILOT_LIMIT:'10000'};
  return {env,sent};
};
const trackRowWrites=(env:any,table?:string)=>{
  const counter={count:0};
  const prepare=env.MOOVIBE_LIBRARY.prepare;
  env.MOOVIBE_LIBRARY.prepare=(sql:string)=>{
    const statement=prepare(sql);
    if(/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)&&(!table||sql.includes(table))){
      const run=statement.run.bind(statement);
      statement.run=async()=>{counter.count++;return run();};
    }
    return statement;
  };
  return counter;
};
// Counts actually affected rows (changes), not executed statements.
const trackChangedRows=(env:any,table:string)=>{
  const counter={count:0};
  const prepare=env.MOOVIBE_LIBRARY.prepare;
  env.MOOVIBE_LIBRARY.prepare=(sql:string)=>{
    const statement=prepare(sql);
    if(/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)&&sql.includes(table)){
      const run=statement.run.bind(statement);
      statement.run=async()=>{const r=await run();counter.count+=Number(r.meta?.changes||0);return r;};
    }
    return statement;
  };
  return counter;
};
let db:Database.Database;
beforeEach(()=>{db=new Database(':memory:');for(const file of fs.readdirSync('migrations').filter(x=>x.endsWith('.sql')).sort())db.exec(fs.readFileSync(`migrations/${file}`,'utf8'));});

describe('pipeline scheduling',()=>{
  it('continues scheduling known backlog when recovery infrastructure fails',async()=>{db.exec(`INSERT INTO movies(tmdb_id,title,collection_status) VALUES(77,'Backlog','complete')`);const {env,sent}=makeEnv(db),prepare=env.MOOVIBE_LIBRARY.prepare;env.MOOVIBE_LIBRARY.prepare=(sql:string)=>{if(sql===STALE_JOBS_SQL)throw Error('D1 recovery read failed');return prepare(sql)};await schedule(env);expect(sent).toContainEqual({type:'ENRICH_MOVIE',key:'enrich:77:v2',payload:{tmdb_id:77}});});
  it('recovers a known discovered movie whose index message was lost',async()=>{db.exec(`INSERT INTO movies(tmdb_id,title,collection_status) VALUES(76,'Known','discovered')`);const {env,sent}=makeEnv(db);await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false,recent_enabled:false});await schedule(env);expect(sent).toContainEqual({type:'INDEX_MOVIE',key:'index:76:v1',payload:{tmdb_id:76}});});
  it('reserves the unchanged total pipeline budget across collection, enrichment and embedding',async()=>{const insert=db.prepare(`INSERT INTO movies(tmdb_id,title,collection_status,enrichment_status,embedding_status) VALUES(?,?,?,?,?)`);for(let i=1;i<=20;i++){insert.run(1000+i,'Collect','discovered','pending','pending');insert.run(2000+i,'Enrich','complete','pending','pending');insert.run(3000+i,'Embed','complete','complete','pending')}const {env,sent}=makeEnv(db);await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false,recent_enabled:false});await schedule(env);expect(sent).toHaveLength(PIPELINE_BUDGET);expect(sent.filter(x=>x.type==='INDEX_MOVIE')).toHaveLength(COLLECTION_BACKLOG_BUDGET);expect(sent.filter(x=>x.type==='ENRICH_MOVIE')).toHaveLength(ENRICHMENT_BACKLOG_BUDGET);expect(sent.filter(x=>x.type==='EMBED_MOVIE')).toHaveLength(EMBEDDING_BACKLOG_BUDGET);});
  it('defaults both discovery lanes to enabled and persists only real changes',async()=>{const {env}=makeEnv(db),writes=trackChangedRows(env,'system_state');expect(await readPipelineControl(env.MOOVIBE_LIBRARY)).toMatchObject({historical_enabled:true,recent_enabled:true});expect((await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false})).changed).toBe(true);expect((await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false})).changed).toBe(false);expect(writes.count).toBe(1);expect((await readPipelineControl(env.MOOVIBE_LIBRARY)).historical_enabled).toBe(false);});
  it('pauses lanes independently while backlog continues',async()=>{db.exec(`INSERT INTO movies(tmdb_id,title,collection_status) VALUES(88,'Backlog','complete')`);const {env,sent}=makeEnv(db);await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false,recent_enabled:true});await schedule(env);expect(sent.some(x=>x.type==='ENRICH_MOVIE'&&x.payload.tmdb_id===88)).toBe(true);const discovery=sent.filter(x=>x.type==='DISCOVER_QUERY');expect(discovery).toHaveLength(RECENT_DISCOVERY_BUDGET);expect(discovery.every(x=>String(x.payload.query_id).startsWith('recent-v2:'))).toBe(true);});
  it('pauses both discovery lanes without stopping enrichment or embedding scheduling',async()=>{db.exec(`INSERT INTO movies(tmdb_id,title,collection_status,enrichment_status,embedding_status) VALUES(81,'Enrich','complete','pending','pending'),(82,'Embed','complete','complete','pending')`);const {env,sent}=makeEnv(db);await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false,recent_enabled:false});await schedule(env);expect(sent.filter(x=>x.type==='DISCOVER_QUERY')).toHaveLength(0);expect(sent).toEqual(expect.arrayContaining([expect.objectContaining({type:'ENRICH_MOVIE'}),expect.objectContaining({type:'EMBED_MOVIE'})]));});
  it('never schedules imported provenance and uses one stable active job per real query',async()=>{
    db.exec(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status) VALUES('legacy-x','old','{}',0,'imported');`);
    const {env,sent}=makeEnv(db);await schedule(env);await schedule(env);
    expect(sent.some(x=>x.payload.query_id==='legacy-x')).toBe(false);
    const keys=sent.filter(x=>x.type==='DISCOVER_QUERY').map(x=>x.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every(x=>x.endsWith(':v1'))).toBe(true);
  });
  it('puts enrichment backlog ahead of the bounded discovery budget',async()=>{
    db.exec(`INSERT INTO movies(tmdb_id,title,collection_status) VALUES(99,'Backlog','complete')`);
    const {env,sent}=makeEnv(db);await schedule(env);
    expect(sent[0]).toMatchObject({type:'ENRICH_MOVIE',key:'enrich:99:v2'});
    expect(sent.filter(x=>x.type==='DISCOVER_QUERY')).toHaveLength(RECENT_DISCOVERY_BUDGET+HISTORICAL_DISCOVERY_BUDGET);
    expect(db.prepare(MOVIE_BACKLOG_SQL).all(COLLECTION_BACKLOG_BUDGET,ENRICHMENT_BACKLOG_BUDGET,EMBEDDING_BACKLOG_BUDGET,PIPELINE_BUDGET)).toHaveLength(1);
  });
  it('gives both lanes their own budget so recent work cannot monopolize historical work',async()=>{
    const {env,sent}=makeEnv(db);await schedule(env);
    const jobs=sent.filter(x=>x.type==='DISCOVER_QUERY');
    const recentIds=new Set(['recent-v2:120','recent-v2:30','recent-v2:upcoming-60']);
    expect(jobs.filter(x=>recentIds.has(x.payload.query_id))).toHaveLength(RECENT_DISCOVERY_BUDGET);
    expect(jobs.filter(x=>!recentIds.has(x.payload.query_id))).toHaveLength(HISTORICAL_DISCOVERY_BUDGET);
  });
  it('eligibility SQL excludes imported rows',()=>{
    db.exec(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status) VALUES('legacy','L','{}',0,'imported'),('history-v2:real','R','{}',1,'pending')`);
    expect(db.prepare(HISTORICAL_DISCOVERY_DUE_SQL).all(10)).toEqual([{query_id:'history-v2:real'}]);
    expect(db.prepare(RECENT_DISCOVERY_DUE_SQL).all(10)).toEqual([]);
    expect(stableDiscoveryKey('real')).toBe('discover:real:v1');
  });
  it('recovers a stale running job and ignores its obsolete delivery until requeued',async()=>{
    db.exec(`INSERT INTO pipeline_jobs(job_key,type,payload_json,status,updated_at) VALUES('enrich:7:v2','ENRICH_MOVIE','{"tmdb_id":7}','running',datetime('now','-31 minutes'))`);
    const {env,sent}=makeEnv(db);await schedule(env);
    expect(sent.some(x=>x.key==='enrich:7:v2')).toBe(true);
    expect((db.prepare(`SELECT status,last_error FROM pipeline_jobs WHERE job_key='enrich:7:v2'`).get() as any)).toMatchObject({status:'queued',last_error:expect.stringContaining('stale lease')});
  });
  it('also releases the discovery-query lease when its job is stale',async()=>{
    db.exec(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status) VALUES('stale-q','Q','{}',1,'running');INSERT INTO pipeline_jobs(job_key,type,payload_json,status,updated_at) VALUES('discover:stale-q:v1','DISCOVER_QUERY','{"query_id":"stale-q"}','running',datetime('now','-31 minutes'))`);
    const {env}=makeEnv(db);await schedule(env);
    expect((db.prepare(`SELECT status,last_error FROM collection_queries WHERE query_id='stale-q'`).get() as any)).toMatchObject({status:'pending',last_error:expect.stringContaining('stale lease')});
  });
  it('second seedQueries run without changes performs zero row writes and keeps legacy untouched',async()=>{
    db.exec(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status) VALUES('legacy-keep','Legacy','{}',0,'imported');`);
    const {env}=makeEnv(db);
    const writes=trackRowWrites(env);
    const first=await seedQueries(env);
    expect(first.inserted).toBe(14);
    expect(first.updated).toBe(0);
    const afterFirst=writes.count;
    expect(afterFirst).toBe(first.inserted);
    const second=await seedQueries(env);
    expect(second).toMatchObject({inserted:0,updated:0});
    expect(writes.count).toBe(afterFirst);
    expect(db.prepare(`SELECT label,params_json,is_executable,status FROM collection_queries WHERE query_id='legacy-keep'`).get()).toEqual({label:'Legacy',params_json:'{}',is_executable:0,status:'imported'});
  });
  it('applies real definition changes as targeted row writes only',async()=>{
    const {env}=makeEnv(db);
    await seedQueries(env);
    const target=discoveryQueries()[0];
    db.prepare(`UPDATE collection_queries SET label='drifted',params_json='{}' WHERE query_id=?`).run(target.id);
    const writes=trackRowWrites(env);
    const result=await seedQueries(env);
    expect(result).toMatchObject({inserted:0,updated:1});
    expect(writes.count).toBe(1);
    expect(db.prepare(`SELECT label,params_json FROM collection_queries WHERE query_id=?`).get(target.id)).toEqual({label:target.label,params_json:JSON.stringify(target.params)});
  });
  it('cron reseeds discovery only when the definition version changes',async()=>{
    const {env}=makeEnv(db);
    await schedule(env);
    const state=db.prepare(`SELECT value FROM system_state WHERE key='discovery_seed_version'`).get() as any;
    expect(state.value).toMatch(/^[0-9a-f]{64}$/);
    const writes=trackRowWrites(env,'collection_queries');
    await schedule(env);
    expect(writes.count).toBe(0);
  });
});

describe('job state machine',()=>{
  it('parks an already queued discovery without attempts, retries, errors or TMDb calls',async()=>{db.exec(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_page) VALUES('paused-q','Q','{}',1,'pending',7);INSERT INTO pipeline_jobs(job_key,type,payload_json,status,attempts) VALUES('discover:paused-q:v1','DISCOVER_QUERY','{"query_id":"paused-q"}','queued',0)`);const {env}=makeEnv(db);await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false});const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);expect(await processJob(env,{type:'DISCOVER_QUERY',key:'discover:paused-q:v1',payload:{query_id:'paused-q'}})).toEqual({retry:false});expect(db.prepare(`SELECT status,attempts,last_error FROM pipeline_jobs WHERE job_key='discover:paused-q:v1'`).get()).toEqual({status:'paused',attempts:0,last_error:null});expect(db.prepare(`SELECT status,next_page FROM collection_queries WHERE query_id='paused-q'`).get()).toEqual({status:'pending',next_page:7});expect(fetcher).not.toHaveBeenCalled();vi.unstubAllGlobals();});
  it('resumes a parked discovery once within the original budget',async()=>{const {env,sent}=makeEnv(db);await seedQueries(env);db.exec(`UPDATE collection_queries SET next_run_at=datetime('now','+1 day');INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_page,next_run_at) VALUES('history-v2:paused','Q','{}',1,'pending',9,CURRENT_TIMESTAMP);INSERT INTO pipeline_jobs(job_key,type,payload_json,status,attempts) VALUES('discover:history-v2:paused:v1','DISCOVER_QUERY','{"query_id":"history-v2:paused"}','paused',0)`);await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false});await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:true});await schedule(env);expect(sent.filter(x=>x.key==='discover:history-v2:paused:v1')).toHaveLength(1);expect(db.prepare(`SELECT status,attempts FROM pipeline_jobs WHERE job_key='discover:history-v2:paused:v1'`).get()).toEqual({status:'queued',attempts:0});expect((db.prepare(`SELECT next_page FROM collection_queries WHERE query_id='history-v2:paused'`).get() as any).next_page).toBe(9);});
  it('keeps retry state and error observable after a failure',async()=>{
    db.exec(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status) VALUES('q','Q','{}',1,'pending');INSERT INTO pipeline_jobs(job_key,type,payload_json) VALUES('discover:q:v1','DISCOVER_QUERY','{"query_id":"q"}')`);
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('busy',{status:503})));
    const {env}=makeEnv(db);const result=await processJob(env,{type:'DISCOVER_QUERY',key:'discover:q:v1',payload:{query_id:'q'}});
    expect(result.retry).toBe(true);
    expect((db.prepare(`SELECT status,attempts,last_error FROM pipeline_jobs WHERE job_key='discover:q:v1'`).get() as any)).toMatchObject({status:'queued',attempts:1,last_error:expect.stringContaining('503')});
    expect((db.prepare(`SELECT status,last_error FROM collection_queries WHERE query_id='q'`).get() as any)).toMatchObject({status:'pending',last_error:expect.stringContaining('503')});
    vi.unstubAllGlobals();
  });
  it('moves an exhausted retry to terminal error without losing last_error',async()=>{
    db.exec(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status) VALUES('final-q','Q','{}',1,'pending');INSERT INTO pipeline_jobs(job_key,type,payload_json,attempts) VALUES('discover:final-q:v1','DISCOVER_QUERY','{"query_id":"final-q"}',4)`);
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('busy',{status:503})));
    const {env}=makeEnv(db);const result=await processJob(env,{type:'DISCOVER_QUERY',key:'discover:final-q:v1',payload:{query_id:'final-q'}});
    expect(result.retry).toBe(false);
    expect((db.prepare(`SELECT status,attempts,last_error FROM pipeline_jobs WHERE job_key='discover:final-q:v1'`).get() as any)).toMatchObject({status:'error',attempts:5,last_error:expect.stringContaining('503')});
    vi.unstubAllGlobals();
  });
  it('a successful enrichment idempotently upserts enrichment and schedules embedding',async()=>{
    const overview='A'.repeat(130);db.prepare(`INSERT INTO movies(tmdb_id,title,overview,collection_status) VALUES(1,'Film',?,'complete')`).run(overview);
    const movieId=(db.prepare(`SELECT id FROM movies WHERE tmdb_id=1`).get() as any).id;
    for(const [id,name] of [[1,'one'],[2,'two'],[3,'three']] as const){db.prepare(`INSERT INTO keywords(id,name) VALUES(?,?)`).run(id,name);db.prepare(`INSERT INTO movie_keywords(movie_id,keyword_id) VALUES(?,?)`).run(movieId,id);}
    db.exec(`INSERT INTO pipeline_jobs(job_key,type,payload_json) VALUES('enrich:1:v2','ENRICH_MOVIE','{"tmdb_id":1}')`);
    const {env,sent}=makeEnv(db);const auditObjects:any[]=[];const consoleSpy=vi.spyOn(console,'log').mockImplementation((value:any)=>{try{const parsed=JSON.parse(String(value));if(parsed.event==='ai_trace')auditObjects.push(parsed);}catch{}});expect((await processJob(env,{type:'ENRICH_MOVIE',key:'enrich:1:v2',payload:{tmdb_id:1}})).retry).toBe(false);
    expect(sent).toContainEqual({type:'EMBED_MOVIE',key:'embed:1:movie-v1',payload:{tmdb_id:1}});
    expect((db.prepare('SELECT COUNT(*) n FROM movie_enrichments').get() as any).n).toBe(1);
    db.exec(`UPDATE pipeline_jobs SET status='queued' WHERE job_key='enrich:1:v2'`);
    await processJob(env,{type:'ENRICH_MOVIE',key:'enrich:1:v2',payload:{tmdb_id:1}});
    expect((db.prepare('SELECT COUNT(*) n FROM movie_enrichments').get() as any).n).toBe(1);
    expect((db.prepare(`SELECT COUNT(*) n FROM pipeline_jobs WHERE job_key='embed:1:movie-v1'`).get() as any).n).toBe(1);
    expect(auditObjects.filter(x=>x.stage==='movie_enrichment')).toHaveLength(1);
    await processJob(env,{type:'EMBED_MOVIE',key:'embed:1:movie-v1',payload:{tmdb_id:1}});
    const embedding=auditObjects.find(x=>x.stage==='movie_embedding');
    expect(embedding).toMatchObject({model:'gemini-embedding-2',dimensions:768,success:true,status:'complete'});
    expect(embedding.input).toContain('Film');expect(embedding.input_hash).toMatch(/^[a-f0-9]{64}$/);expect(embedding).not.toHaveProperty('values');expect(JSON.stringify(embedding)).not.toContain('0.01,0.01');
    expect(auditObjects.every(x=>x.service==='moovibe'&&x.event==='ai_trace')).toBe(true);consoleSpy.mockRestore();
  });
});

describe('pipeline control API',()=>{
  it('requires Worker authentication and rejects arbitrary state keys',async()=>{const {env}=makeEnv(db);env.ADMIN_TOKEN='internal';expect((await pipelineWorker.fetch(new Request('https://worker.test/admin/pipeline-control'),env)).status).toBe(401);const invalid=await pipelineWorker.fetch(new Request('https://worker.test/admin/pipeline-control',{method:'POST',headers:{authorization:'Bearer internal','content-type':'application/json'},body:JSON.stringify({last_cron_at:false})}),env);expect(invalid.status).toBe(422);expect(await readPipelineControl(env.MOOVIBE_LIBRARY)).toMatchObject({historical_enabled:true,recent_enabled:true});});
  it('persists a valid authenticated change and returns disjoint backlog metrics',async()=>{db.exec(`INSERT INTO movies(tmdb_id,title,collection_status,enrichment_status,embedding_status,created_at,details_fetched_at,enriched_at,embedded_at) VALUES(901,'Collect','discovered','pending','pending','2026-10-12 01:00:00',NULL,NULL,NULL),(902,'Enrich','complete','pending','pending','2026-10-11 01:00:00','2026-10-12 01:30:00',NULL,NULL),(903,'Embed','complete','complete','pending','2026-10-11 01:00:00','2026-10-11 02:00:00','2026-10-12 02:00:00',NULL),(904,'Ready','complete','complete','complete','2026-10-11 01:00:00','2026-10-11 02:00:00','2026-10-11 03:00:00','2026-10-12 03:00:00');INSERT INTO pipeline_jobs(job_key,type,payload_json,status,completed_at) VALUES('done:904','EMBED_MOVIE','{}','done','2026-10-12 03:01:00');INSERT INTO system_state(key,value) VALUES('last_cron_at','2026-10-12 03:02:00')`);const {env}=makeEnv(db);env.ADMIN_TOKEN='internal';const changed=await pipelineWorker.fetch(new Request('https://worker.test/admin/pipeline-control',{method:'POST',headers:{authorization:'Bearer internal','content-type':'application/json'},body:JSON.stringify({historical_enabled:false})}),env);expect(changed.status).toBe(200);const data:any=await changed.json();expect(data.control).toMatchObject({historical_enabled:false,recent_enabled:true});expect(data.backlog).toMatchObject({awaiting_collection:1,awaiting_enrichment:1,awaiting_embedding:1,vectorized:1});expect(data.activity).toMatchObject({last_discovery_at:'2026-10-12 01:00:00',last_details_at:'2026-10-12 01:30:00',last_enriched_at:'2026-10-12 02:00:00',last_embedded_at:'2026-10-12 03:00:00',last_job_completed_at:'2026-10-12 03:01:00'});expect(data.health.last_cron_completed_at).toBe('2026-10-12 03:02:00');const read:any=await (await pipelineWorker.fetch(new Request('https://worker.test/admin/pipeline-control',{headers:{authorization:'Bearer internal'}}),env)).json();expect(read.control.historical_enabled).toBe(false);});
});

describe('discovery pause boundaries',()=>{
  it('finishes the current page, then preserves the next page when paused in flight',async()=>{db.exec(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_page,next_run_at) VALUES('history-v2:boundary','Boundary','{}',1,'pending',4,CURRENT_TIMESTAMP);INSERT INTO pipeline_jobs(job_key,type,payload_json,status) VALUES('discover:history-v2:boundary:v1','DISCOVER_QUERY','{"query_id":"history-v2:boundary"}','queued')`);const {env}=makeEnv(db);let calls=0;vi.stubGlobal('fetch',vi.fn(async()=>{calls++;await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false});return new Response(JSON.stringify({results:[{}],total_pages:10}),{status:200})}));await processJob(env,{type:'DISCOVER_QUERY',key:'discover:history-v2:boundary:v1',payload:{query_id:'history-v2:boundary'}});expect(calls).toBe(1);expect(db.prepare(`SELECT next_page,status FROM collection_queries WHERE query_id='history-v2:boundary'`).get()).toEqual({next_page:5,status:'pending'});vi.unstubAllGlobals();});
});

describe('genre identity resolution',()=>{
  const details=(genres:any[])=>({genres,production_countries:[],spoken_languages:[]});
  const credits={crew:[],cast:[]};
  const keywords={keywords:[]};
  const movieOf=(tmdbId:number)=>{db.prepare(`INSERT INTO movies(tmdb_id,title) VALUES(?,'Film')`).run(tmdbId);return (db.prepare(`SELECT id FROM movies WHERE tmdb_id=?`).get(tmdbId) as any).id;};

  it('reuses the existing row when the genre name already exists under a different id',async()=>{
    db.prepare(`INSERT INTO genres(id,name) VALUES(-100,'Drama')`).run();
    const movieId=movieOf(1);
    const {env}=makeEnv(db);
    await replaceRelations(env,movieId,details([{id:18,name:'Drama'}]),credits,keywords);
    expect((db.prepare(`SELECT COUNT(*) n FROM genres`).get() as any).n).toBe(1);
    expect(db.prepare(`SELECT genre_id FROM movie_genres WHERE movie_id=?`).get(movieId)).toEqual({genre_id:-100});
  });
  it('keeps a compatible id+name pair as a single canonical row',async()=>{
    db.prepare(`INSERT INTO genres(id,name) VALUES(18,'Drama')`).run();
    const movieId=movieOf(1);
    const {env}=makeEnv(db);
    await replaceRelations(env,movieId,details([{id:18,name:'Drama'}]),credits,keywords);
    expect((db.prepare(`SELECT COUNT(*) n FROM genres`).get() as any).n).toBe(1);
    expect(db.prepare(`SELECT genre_id FROM movie_genres WHERE movie_id=?`).get(movieId)).toEqual({genre_id:18});
  });
  it('renames a stale id in place only when the new name is free, never rewriting the PK',async()=>{
    db.prepare(`INSERT INTO genres(id,name) VALUES(18,'Legacy Name')`).run();
    const movieId=movieOf(1);
    const {env}=makeEnv(db);
    await replaceRelations(env,movieId,details([{id:18,name:'Drama'}]),credits,keywords);
    expect(db.prepare(`SELECT id,name FROM genres WHERE id=18`).get()).toEqual({id:18,name:'Drama'});
    expect((db.prepare(`SELECT COUNT(*) n FROM genres`).get() as any).n).toBe(1);
  });
  it('reprocessing the same film is idempotent',async()=>{
    const movieId=movieOf(1);
    const {env}=makeEnv(db);
    const payload=details([{id:18,name:'Drama'},{id:28,name:'Action'}]);
    await replaceRelations(env,movieId,payload,credits,keywords);
    const genresAfter=(db.prepare(`SELECT COUNT(*) n FROM genres`).get() as any).n;
    const relationsAfter=(db.prepare(`SELECT COUNT(*) n FROM movie_genres`).get() as any).n;
    await replaceRelations(env,movieId,payload,credits,keywords);
    expect((db.prepare(`SELECT COUNT(*) n FROM genres`).get() as any).n).toBe(genresAfter);
    expect((db.prepare(`SELECT COUNT(*) n FROM movie_genres`).get() as any).n).toBe(relationsAfter);
    expect(genresAfter).toBe(2);
    expect(relationsAfter).toBe(2);
  });
  it('lets two films share one genre even when their TMDb ids conflict',async()=>{
    const first=movieOf(1); const second=movieOf(2);
    const {env}=makeEnv(db);
    await replaceRelations(env,first,details([{id:18,name:'Drama'}]),credits,keywords);
    // Before the fix this second relation blew up with UNIQUE(genres.name).
    await replaceRelations(env,second,details([{id:9999,name:'Drama'}]),credits,keywords);
    expect((db.prepare(`SELECT COUNT(*) n FROM genres`).get() as any).n).toBe(1);
    expect((db.prepare(`SELECT COUNT(*) n FROM movie_genres`).get() as any).n).toBe(2);
    expect(db.prepare(`SELECT genre_id FROM movie_genres WHERE movie_id=?`).get(second)).toEqual({genre_id:18});
  });
});

const tmdbDetails=()=>new Response(JSON.stringify({
  title:'Film 5',original_title:'Orig 5',overview:'Story of a film',release_date:'2001-02-03',original_language:'en',
  runtime:90,popularity:5,vote_average:7,vote_count:10,poster_path:'/p.jpg',backdrop_path:'/b.jpg',
  tagline:'T',status:'Released',homepage:'https://h',imdb_id:'tt1',
  genres:[{id:18,name:'Drama'}],
  production_countries:[{iso_3166_1:'US',name:'USA'}],
  spoken_languages:[{iso_639_1:'en',english_name:'English',name:'English'}],
  keywords:{keywords:[{id:100,name:'memory'}]},
  credits:{crew:[{id:7,name:'Dir',original_name:'Dir',known_for_department:'Directing',job:'Director',department:'Directing',order:0}],cast:[]},
  external_ids:{imdb_id:'tt1'}
}),{status:200,headers:{'content-type':'application/json'}});

describe('fetch lifecycle',()=>{
  it('marks the movie complete only after relations are persisted and stays recoverable on failure',async()=>{
    db.prepare(`INSERT INTO movies(tmdb_id,title,collection_status) VALUES(5,'Seed','discovered')`).run();
    db.prepare(`INSERT INTO pipeline_jobs(job_key,type,payload_json) VALUES('fetch:5:v1','FETCH_MOVIE','{"tmdb_id":5}')`).run();
    vi.stubGlobal('fetch',vi.fn(()=>Promise.resolve(tmdbDetails())));
    const {env,sent}=makeEnv(db);
    env.MOOVIBE_LIBRARY.batch=async()=>{throw new Error('D1_ERROR: UNIQUE constraint failed: genres.name');};
    const failed=await processJob(env,{type:'FETCH_MOVIE',key:'fetch:5:v1',payload:{tmdb_id:5}});
    expect(failed.retry).toBe(true);
    const movie=db.prepare(`SELECT collection_status,details_fetched_at,last_error FROM movies WHERE tmdb_id=5`).get() as any;
    expect(movie.collection_status).toBe('discovered');   // not falsely complete
    expect(movie.details_fetched_at).toBeNull();          // completion step never ran
    expect(movie.last_error).toContain('genres.name');    // observable failure
    expect(sent.some(x=>x.type==='ENRICH_MOVIE')).toBe(false);
    expect(db.prepare(`SELECT status,last_error,attempts FROM pipeline_jobs WHERE job_key='fetch:5:v1'`).get()).toMatchObject({status:'queued',attempts:1,last_error:expect.stringContaining('genres.name')});
    // Retry succeeds and only then completes.
    db.prepare(`UPDATE pipeline_jobs SET status='queued',attempts=0,available_at=CURRENT_TIMESTAMP WHERE job_key='fetch:5:v1'`).run();
    env.MOOVIBE_LIBRARY.batch=async(xs:Statement[])=>Promise.all(xs.map(x=>x.run()));
    const ok=await processJob(env,{type:'FETCH_MOVIE',key:'fetch:5:v1',payload:{tmdb_id:5}});
    expect(ok.retry).toBe(false);
    const done=db.prepare(`SELECT collection_status,details_fetched_at,last_error FROM movies WHERE tmdb_id=5`).get() as any;
    expect(done.collection_status).toBe('complete');
    expect(done.details_fetched_at).not.toBeNull();
    expect(done.last_error).toBeNull();
    expect(sent.some(x=>x.type==='ENRICH_MOVIE'&&x.key==='enrich:5:v2')).toBe(true);
    expect((db.prepare(`SELECT COUNT(*) n FROM genres WHERE name='Drama'`).get() as any).n).toBe(1);
    vi.unstubAllGlobals();
  });
});

describe('known failure recovery',()=>{
  const seedFailures=()=>{
    db.prepare(`INSERT INTO movies(tmdb_id,title,collection_status) VALUES(3,'A','complete'),(4,'B','complete')`).run();
    const stmt=db.prepare(`INSERT INTO pipeline_jobs(job_key,type,payload_json,status,attempts,last_error) VALUES(?,?,?,'error',5,?)`);
    stmt.run('enrich:1:v2','ENRICH_MOVIE','{"tmdb_id":1}','Illegal invocation: function called with incorrect `this` reference');
    stmt.run('enrich:2:v2','ENRICH_MOVIE','{"tmdb_id":2}','Gemini 429 rate limited');
    stmt.run('fetch:3:v1','FETCH_MOVIE','{"tmdb_id":3}','D1_ERROR: UNIQUE constraint failed: genres.name');
    stmt.run('fetch:4:v1','FETCH_MOVIE','{"tmdb_id":4}','TMDb 404: not found');
  };
  it('requeues only the known fixed errors and restores honest movie state',async()=>{
    seedFailures();
    const {env,sent}=makeEnv(db);
    const result=await requeueKnownFailures(env);
    expect(result.requeued).toEqual({ENRICH_MOVIE:1,FETCH_MOVIE:1});
    expect(result.total).toBe(2);
    expect(result.movies_reset).toBe(1);
    expect(db.prepare(`SELECT status,attempts,last_error FROM pipeline_jobs WHERE job_key='enrich:1:v2'`).get()).toMatchObject({status:'queued',attempts:0,last_error:null});
    expect(db.prepare(`SELECT status FROM pipeline_jobs WHERE job_key='enrich:2:v2'`).get()).toMatchObject({status:'error'});
    expect(db.prepare(`SELECT status FROM pipeline_jobs WHERE job_key='fetch:4:v1'`).get()).toMatchObject({status:'error'});
    expect(db.prepare(`SELECT collection_status FROM movies WHERE tmdb_id=3`).get()).toMatchObject({collection_status:'discovered'});
    expect(db.prepare(`SELECT collection_status FROM movies WHERE tmdb_id=4`).get()).toMatchObject({collection_status:'complete'});
    expect(sent.map(x=>x.key).sort()).toEqual(['enrich:1:v2','fetch:3:v1']);
  });
  it('is idempotent: a second run recovers nothing and sends nothing',async()=>{
    seedFailures();
    const {env,sent}=makeEnv(db);
    const first=await requeueKnownFailures(env);
    expect(first.total).toBe(2);
    const sentAfterFirst=sent.length;
    const second=await requeueKnownFailures(env);
    expect(second).toMatchObject({total:0,requeued:{ENRICH_MOVIE:0,FETCH_MOVIE:0},movies_reset:0});
    expect(sent.length).toBe(sentAfterFirst);
  });
});

describe('recent releases discovery',()=>{
  const result=(id:number)=>({id,title:`Film ${id}`,original_title:`Film ${id}`,overview:'Story',release_date:'2020-01-01',original_language:'en',popularity:1,vote_average:1,vote_count:1,poster_path:null,backdrop_path:null,adult:false,video:false});
  const pagedFetch=(requested:number[],totalPages:number,failAt?:number)=>vi.fn((input:any)=>{
    const page=Number(new URL(String(input)).searchParams.get('page'));requested.push(page);
    if(page===failAt)return Promise.resolve(new Response('busy',{status:503}));
    return Promise.resolve(new Response(JSON.stringify({results:[result(1000+page)],total_pages:totalPages}),{status:200,headers:{'content-type':'application/json'}}));
  });

  it('processes five historical pages in one job and advances next_page',async()=>{
    db.prepare(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_page,next_run_at) VALUES('history','History','{}',1,'pending',7,CURRENT_TIMESTAMP)`).run();
    const requested:number[]=[];vi.stubGlobal('fetch',pagedFetch(requested,20));
    const {env}=makeEnv(db);await discover(env,{type:'DISCOVER_QUERY',key:'discover:history:v1',payload:{query_id:'history'}});
    expect(requested).toEqual([7,8,9,10,11]);
    expect(db.prepare(`SELECT next_page,status FROM collection_queries WHERE query_id='history'`).get()).toEqual({next_page:12,status:'pending'});
    vi.unstubAllGlobals();
  });
  it('processes three recent pages in one job',async()=>{
    db.prepare(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_run_at) VALUES('recent-global-30','Recent','{"lane":"recent"}',1,'pending',CURRENT_TIMESTAMP)`).run();
    const requested:number[]=[];vi.stubGlobal('fetch',pagedFetch(requested,20));
    const {env}=makeEnv(db);await discover(env,{type:'DISCOVER_QUERY',key:'discover:recent-global-30:v1',payload:{query_id:'recent-global-30'}});
    expect(requested).toEqual([1,2,3]);
    expect(db.prepare(`SELECT next_page FROM collection_queries WHERE query_id='recent-global-30'`).get()).toEqual({next_page:4});
    vi.unstubAllGlobals();
  });
  it('wraps to page 1 when total_pages is reached',async()=>{
    db.prepare(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_run_at) VALUES('short-history','Short','{}',1,'pending',CURRENT_TIMESTAMP)`).run();
    const requested:number[]=[];vi.stubGlobal('fetch',pagedFetch(requested,2));
    const {env}=makeEnv(db);await discover(env,{type:'DISCOVER_QUERY',key:'discover:short-history:v1',payload:{query_id:'short-history'}});
    expect(requested).toEqual([1,2]);
    expect(db.prepare(`SELECT next_page FROM collection_queries WHERE query_id='short-history'`).get()).toEqual({next_page:1});
    vi.unstubAllGlobals();
  });
  it('caps newest-global at five pages per cycle instead of following hundreds of pages',async()=>{
    db.prepare(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_page,next_run_at) VALUES('newest-global','Newest','{"lane":"recent"}',1,'pending',4,CURRENT_TIMESTAMP)`).run();
    const requested:number[]=[];vi.stubGlobal('fetch',pagedFetch(requested,500));
    const {env}=makeEnv(db);await discover(env,{type:'DISCOVER_QUERY',key:'discover:newest-global:v1',payload:{query_id:'newest-global'}});
    expect(requested).toEqual([4,5]);
    expect(db.prepare(`SELECT next_page FROM collection_queries WHERE query_id='newest-global'`).get()).toEqual({next_page:1});
    vi.unstubAllGlobals();
  });
  it('keeps the failing page as next_page when an error interrupts a block',async()=>{
    db.prepare(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_run_at) VALUES('error-history','Error','{}',1,'pending',CURRENT_TIMESTAMP)`).run();
    const requested:number[]=[];vi.stubGlobal('fetch',pagedFetch(requested,20,2));
    const {env}=makeEnv(db);
    await expect(discover(env,{type:'DISCOVER_QUERY',key:'discover:error-history:v1',payload:{query_id:'error-history'}})).rejects.toThrow('503');
    expect(requested).toEqual([1,2]);
    expect(db.prepare(`SELECT next_page FROM collection_queries WHERE query_id='error-history'`).get()).toEqual({next_page:2});
    vi.unstubAllGlobals();
  });
  it('queues FETCH_MOVIE for a genuinely new discovery',async()=>{
    db.prepare(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_run_at) VALUES('new-history','New','{}',1,'pending',CURRENT_TIMESTAMP)`).run();
    const requested:number[]=[];vi.stubGlobal('fetch',pagedFetch(requested,1));
    const {env,sent}=makeEnv(db);await discover(env,{type:'DISCOVER_QUERY',key:'discover:new-history:v1',payload:{query_id:'new-history'}});
    expect(sent).toContainEqual({type:'INDEX_MOVIE',key:'index:1001:v1',payload:{tmdb_id:1001}});
    vi.unstubAllGlobals();
  });
  it('computes the date window at runtime while ids and stored params stay date-free',async()=>{
    db.prepare(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_run_at) VALUES('recent-global-120','RECENT 120d',?,1,'pending',CURRENT_TIMESTAMP)`).run(JSON.stringify({lane:'recent',lookback_days:120,sort_by:'primary_release_date.desc'}));
    const requested:string[]=[];
    vi.stubGlobal('fetch',vi.fn((input:any)=>{requested.push(String(input));return Promise.resolve(new Response(JSON.stringify({results:[],total_pages:1}),{status:200,headers:{'content-type':'application/json'}}));}));
    const {env}=makeEnv(db);
    await discover(env,{type:'DISCOVER_QUERY',key:'discover:recent-global-120:v1',payload:{query_id:'recent-global-120'}});
    const url=new URL(requested[0]);
    const today=new Date().toISOString().slice(0,10);
    const gte=new Date(Date.now()-120*86400000).toISOString().slice(0,10);
    expect(url.searchParams.get('primary_release_date.gte')).toBe(gte);
    expect(url.searchParams.get('primary_release_date.lte')).toBe(today);
    expect(url.searchParams.get('lane')).toBeNull();
    expect(url.searchParams.get('lookback_days')).toBeNull();
    const stored=db.prepare(`SELECT params_json,next_run_at FROM collection_queries WHERE query_id='recent-global-120'`).get() as any;
    expect(JSON.parse(stored.params_json)).toEqual({lane:'recent',lookback_days:120,sort_by:'primary_release_date.desc'});
    expect(stored.params_json).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    const hours=(Date.parse(`${stored.next_run_at.replace(' ','T')}Z`)-Date.now())/3600000;
    expect(hours).toBeGreaterThan(3.5);
    expect(hours).toBeLessThan(4.5);
    vi.unstubAllGlobals();
  });
  it('selects recent and historical due queries independently',()=>{
    db.exec(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,last_run_at) VALUES
      ('history-v2:old-scan','Old','{}',1,'pending',datetime('now','-1 day')),
      ('recent-v2:30','Recent','{"lane":"recent","lookback_days":30}',1,'pending',datetime('now')),
      ('recent-v2:upcoming-60','Soon','{"lane":"recent","upcoming_days":60}',1,'pending',datetime('now'))`);
    const recentDue=db.prepare(RECENT_DISCOVERY_DUE_SQL).all(10) as any[];
    const historicalDue=db.prepare(HISTORICAL_DISCOVERY_DUE_SQL).all(10) as any[];
    expect(recentDue.map(r=>r.query_id)).toEqual(['recent-v2:30','recent-v2:upcoming-60']);
    expect(historicalDue.map(r=>r.query_id)).toEqual(['history-v2:old-scan']);
  });
  it('does not re-enqueue or rewrite a rediscovered completed movie',async()=>{
    db.prepare(`INSERT INTO movies(tmdb_id,title,overview,release_date,release_year,original_language,popularity,vote_average,vote_count,poster_path,backdrop_path,collection_status,enrichment_status,updated_at) VALUES(42,'Existing','Story','2001-02-03',2001,'en',7.5,7.1,100,'/p.jpg','/b.jpg','complete','complete',datetime('now','-2 days'))`).run();
    db.prepare(`INSERT INTO collection_queries(query_id,label,params_json,is_executable,status,next_run_at) VALUES('q-existing','Q','{}',1,'pending',CURRENT_TIMESTAMP)`).run();
    const movieId=(db.prepare(`SELECT id FROM movies WHERE tmdb_id=42`).get() as any).id;
    db.prepare(`INSERT INTO movie_discovery_sources(movie_id,query_id,last_seen_at) VALUES(?,'q-existing',datetime('now','-2 days'))`).run(movieId);
    const before=db.prepare(`SELECT updated_at FROM movies WHERE tmdb_id=42`).get() as any;
    const sourceBefore=db.prepare(`SELECT last_seen_at FROM movie_discovery_sources WHERE movie_id=?`).get(movieId) as any;
    vi.stubGlobal('fetch',vi.fn(()=>Promise.resolve(new Response(JSON.stringify({results:[{id:42,title:'Existing',original_title:'Existing',overview:'Story',release_date:'2001-02-03',original_language:'en',popularity:7.5,vote_average:7.1,vote_count:100,poster_path:'/p.jpg',backdrop_path:'/b.jpg',adult:false,video:false}],total_pages:1}),{status:200,headers:{'content-type':'application/json'}}))));
    const {env,sent}=makeEnv(db);
    const movieWrites=trackChangedRows(env,'movies');
    const sourceWrites=trackChangedRows(env,'movie_discovery_sources');
    await discover(env,{type:'DISCOVER_QUERY',key:'discover:q-existing:v1',payload:{query_id:'q-existing'}});
    // Rediscovery alone never re-enriches, re-fetches or re-embeds a completed movie.
    expect(sent.filter(x=>x.type==='FETCH_MOVIE'||x.type==='ENRICH_MOVIE'||x.type==='EMBED_MOVIE')).toHaveLength(0);
    // And an unchanged rediscovery costs zero row writes.
    expect(movieWrites.count).toBe(0);
    expect(sourceWrites.count).toBe(0);
    expect((db.prepare(`SELECT updated_at FROM movies WHERE tmdb_id=42`).get() as any).updated_at).toBe(before.updated_at);
    expect((db.prepare(`SELECT last_seen_at FROM movie_discovery_sources WHERE movie_id=?`).get(movieId) as any).last_seen_at).toBe(sourceBefore.last_seen_at);
    vi.unstubAllGlobals();
  });
});


describe('durable Queue transport',()=>{
  it('does not republish valid queued deliveries over repeated cron runs',async()=>{
    const {env,sent}=makeEnv(db);
    await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false,recent_enabled:false});
    db.exec(`INSERT INTO movies(tmdb_id,title,collection_status) VALUES(98765,'Transport','complete')`);
    await schedule(env);
    db.exec(`UPDATE pipeline_jobs SET updated_at=datetime('now','-2 hours')`);
    await schedule(env);
    expect(sent.filter(j=>j.key==='enrich:98765:v2')).toHaveLength(1);
  });
  it('stops after the first 10253 and keeps jobs without execution attempts',async()=>{
    const {env}=makeEnv(db);
    const send=vi.fn().mockRejectedValue(new Error('FreeTierLimitExceeded (10253)'));
    env.PIPELINE_QUEUE.send=send;
    for(let i=0;i<100;i++) db.prepare(`INSERT INTO pipeline_jobs(job_key,type,payload_json,status) VALUES(?,'EMBED_MOVIE','{}','queued')`).run('quota:'+i);
    const result=await schedule(env);
    expect(send).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ok:false,queue:'limited'});
    await schedule(env);
    expect(send).toHaveBeenCalledTimes(1);
    expect(db.prepare(`SELECT SUM(attempts) n FROM pipeline_jobs`).get()).toMatchObject({n:0});
  });
});


describe('Queue transport recovery boundaries',()=>{
  it('repairs unpublished and expired messages but leaves future deferrals alone',async()=>{
    const {env,sent}=makeEnv(db);
    await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false,recent_enabled:false});
    db.exec(`INSERT INTO pipeline_jobs(job_key,type,payload_json,status,queue_lease_until,available_at) VALUES
      ('unsent','EMBED_MOVIE','{}','queued',NULL,CURRENT_TIMESTAMP),
      ('expired','EMBED_MOVIE','{}','queued',datetime('now','-1 minute'),CURRENT_TIMESTAMP),
      ('deferred','EMBED_MOVIE','{}','queued',NULL,datetime('now','+1 hour'))`);
    await schedule(env);
    expect(sent.map(j=>j.key).sort()).toEqual(['expired','unsent']);
    await schedule(env);
    expect(sent).toHaveLength(2);
  });
  it('resumes after cooldown and rejects new publications at the local budget',async()=>{
    const {env,sent}=makeEnv(db);
    await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false,recent_enabled:false});
    db.exec(`INSERT INTO pipeline_jobs(job_key,type,payload_json,status) VALUES('waiting','EMBED_MOVIE','{}','queued');
      UPDATE queue_transport SET day=date('now'),estimated_operations=7998`);
    expect(await schedule(env)).toMatchObject({ok:false,queue:'limited'});
    expect(sent).toHaveLength(0);
    db.exec(`UPDATE queue_transport SET day=date('now','-1 day'),blocked_until=datetime('now','-1 minute')`);
    expect(await schedule(env)).toMatchObject({ok:true});
    expect(sent).toHaveLength(1);
  });
  it('returns safe administrative JSON when Queue capacity is exhausted',async()=>{
    const {env}=makeEnv(db);env.ADMIN_TOKEN='test';
    env.PIPELINE_QUEUE.send=vi.fn().mockRejectedValue(Error('10253'));
    const response=await pipelineWorker.fetch(new Request('https://example.com/admin/run',{headers:{authorization:'Bearer test'}}),env);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ok:false,scheduler:'completed',queue:'limited'});
  });
});


describe('throughput and bounded failure recovery',()=>{
  it('recovers a failed movie to complete, preserves history and counts unique movies once',async()=>{
    const {recoverFailures,recoveryProgress,throughputStatus,diagnoseFailures}=await import('../workers/pipeline/src/failure-recovery');
    db.exec(`INSERT INTO movies(tmdb_id,title,collection_status,enrichment_status,embedding_status,details_fetched_at) VALUES(8801,'Recovery','error','complete','error',CURRENT_TIMESTAMP);
      INSERT INTO movie_enrichments(movie_id,model,schema_version) SELECT id,'test','v2' FROM movies WHERE tmdb_id=8801;
      INSERT INTO pipeline_jobs(job_key,type,payload_json,status,attempts,last_error) VALUES('embed:8801:movie-v1','EMBED_MOVIE','{"tmdb_id":8801}','error',5,'[UNKNOWN] vector service unavailable')`);
    const {env,sent}=makeEnv(db);
    const before=db.prepare('SELECT * FROM pipeline_jobs').all();
    const diagnosis=await diagnoseFailures(env.MOOVIBE_LIBRARY,'UNKNOWN',10);
    expect(diagnosis.items).toHaveLength(1);expect(diagnosis.items[0].eligible).toBe(true);
    expect(db.prepare('SELECT * FROM pipeline_jobs').all()).toEqual(before);expect(sent).toHaveLength(0);
    const result=await recoverFailures(env.MOOVIBE_LIBRARY,['embed:8801:movie-v1']);
    expect(result).toMatchObject({recovered:1,completed:0,pending:1});expect(sent).toHaveLength(0);
    const again=await recoverFailures(env.MOOVIBE_LIBRARY,['embed:8801:movie-v1']);expect(again.recovered).toBe(0);
    const job={key:'embed:8801:movie-v1',type:'EMBED_MOVIE' as const,payload:{tmdb_id:8801}};
    await Promise.all([processJob(env,job),processJob(env,job)]);
    expect(db.prepare('SELECT collection_status,enrichment_status,embedding_status,last_error FROM movies').get()).toEqual({collection_status:'complete',enrichment_status:'complete',embedding_status:'complete',last_error:null});
    expect(await recoveryProgress(env.MOOVIBE_LIBRARY,result.batch_id)).toMatchObject({completed:1,pending:0,failed_again:0});
    const stats=await throughputStatus(env.MOOVIBE_LIBRARY);expect(stats.completed).toMatchObject({unique_completed:1,recovered_movies:1});expect(stats.attempts).toMatchObject({total:1,successful:1,failed:0});
    expect(db.prepare(`SELECT outcome,error FROM pipeline_attempts ORDER BY id`).all()).toEqual([{outcome:'failed',error:'[UNKNOWN] vector service unavailable'},{outcome:'success',error:null}]);
    await processJob(env,job);expect(db.prepare('SELECT COUNT(*) n FROM movie_completions').get()).toEqual({n:1});
  });
  it('rejects oversized batches and configuration failures while preserving terminal intent',async()=>{
    const {recoverFailures,diagnoseFailures}=await import('../workers/pipeline/src/failure-recovery');const {env}=makeEnv(db);
    db.exec(`INSERT INTO pipeline_jobs(job_key,type,payload_json,status,last_error) VALUES('bad','ENRICH_MOVIE','{"tmdb_id":1}','error','[INVALID_CREDENTIAL] Groq invalid key')`);
    await expect(recoverFailures(env.MOOVIBE_LIBRARY,Array(51).fill('bad'))).rejects.toThrow('invalid_recovery_batch');
    expect((await diagnoseFailures(env.MOOVIBE_LIBRARY)).items[0]).toMatchObject({eligible:false,ineligible_reason:'configuration_or_source_fix_required'});
    expect((await recoverFailures(env.MOOVIBE_LIBRARY,['bad'])).recovered).toBe(0);
    expect(db.prepare('SELECT status FROM pipeline_jobs').get()).toEqual({status:'error'});
  });
  it('does not report publication failure as recovered generation',async()=>{
    const {recoverGenerationBacklog}=await import('../workers/pipeline/src/index');const {env}=makeEnv(db);
    db.exec(`INSERT INTO movies(tmdb_id,title,collection_status) VALUES(8802,'No queue','complete');
      INSERT INTO pipeline_jobs(job_key,type,payload_json,status,last_error) VALUES('enrich:8802:v2','ENRICH_MOVIE','{"tmdb_id":8802}','error','Groq transient');
      UPDATE queue_transport SET blocked_until=datetime('now','+1 day'),reason='QUEUE_FREE_TIER_10253'`);
    expect(await recoverGenerationBacklog(env,1,false)).toMatchObject({requeued:0});
    expect(db.prepare('SELECT status,publication_state FROM pipeline_jobs').get()).toEqual({status:'queued',publication_state:'queue_quota'});
  });
  it('reconciles duplicate publishers without wasting operations and repairs expired publication intent',async()=>{
    const {env,sent}=makeEnv(db);await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false,recent_enabled:false});
    db.exec(`INSERT INTO pipeline_jobs(job_key,type,payload_json) VALUES('embed:8803:movie-v1','EMBED_MOVIE','{"tmdb_id":8803}')`);
    await Promise.all([schedule(env),schedule(env)]);expect(sent).toHaveLength(1);
    expect(db.prepare('SELECT estimated_operations FROM queue_transport').get()).toEqual({estimated_operations:3});
    db.exec(`UPDATE pipeline_jobs SET queue_lease_until=datetime('now','-1 minute'),publication_state='publishing'`);
    await schedule(env);expect(sent).toHaveLength(2);
    expect(db.prepare('SELECT publication_state FROM pipeline_jobs').get()).toEqual({publication_state:'awaiting_delivery'});
  });
  it('ignores obsolete publication tokens without releasing the new owner',async()=>{
    const {env}=makeEnv(db);db.exec(`INSERT INTO pipeline_jobs(job_key,type,payload_json,queue_publication_token,queue_lease_until,publication_state) VALUES('embed:8805:movie-v1','EMBED_MOVIE','{"tmdb_id":8805}','current',datetime('now','+24 hours'),'awaiting_delivery')`);
    const message={body:{key:'embed:8805:movie-v1',type:'EMBED_MOVIE',payload:{tmdb_id:8805},publicationToken:'obsolete'},ack:vi.fn(),retry:vi.fn()};
    await pipelineWorker.queue({messages:[message]} as any,env);expect(message.ack).toHaveBeenCalledOnce();
    expect(db.prepare('SELECT status,attempts,queue_publication_token,publication_state FROM pipeline_jobs').get()).toEqual({status:'queued',attempts:0,queue_publication_token:'current',publication_state:'awaiting_delivery'});
  });
  it('terminates repeatedly abandoned execution leases instead of retrying forever',async()=>{
    const {env,sent}=makeEnv(db);await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false,recent_enabled:false});
    db.exec(`INSERT INTO pipeline_jobs(job_key,type,payload_json,status,attempts,updated_at) VALUES('embed:8806:movie-v1','EMBED_MOVIE','{"tmdb_id":8806}','running',5,datetime('now','-1 hour'))`);
    await schedule(env);expect(sent).toHaveLength(0);expect(db.prepare('SELECT status,last_error FROM pipeline_jobs').get()).toMatchObject({status:'error',last_error:expect.stringContaining('STALE_RETRY_EXHAUSTED')});
  });
  it('protects ambiguous sends for retention instead of republishing after five minutes',async()=>{
    const {env}=makeEnv(db);await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false,recent_enabled:false});
    db.exec(`INSERT INTO pipeline_jobs(job_key,type,payload_json) VALUES('ambiguous','EMBED_MOVIE','{"tmdb_id":8807}')`);
    env.PIPELINE_QUEUE.send=vi.fn(async()=>{throw Error('network connection lost');});await schedule(env);
    expect(db.prepare('SELECT publication_state FROM pipeline_jobs').get()).toEqual({publication_state:'publication_unknown'});
    db.exec(`UPDATE queue_transport SET blocked_until=datetime('now','-1 minute')`);await schedule(env);
    expect(env.PIPELINE_QUEUE.send).toHaveBeenCalledOnce();
  });
  it('reports failures again and stops after the normal retry budget',async()=>{
    const {recoverFailures,recoveryProgress}=await import('../workers/pipeline/src/failure-recovery');const {env}=makeEnv(db);
    db.exec(`INSERT INTO movies(tmdb_id,title,collection_status,enrichment_status) VALUES(8808,'No enrichment','complete','error');
      INSERT INTO pipeline_jobs(job_key,type,payload_json,status,last_error) VALUES('retry-budget','EMBED_MOVIE','{"tmdb_id":8808}','error','[UNKNOWN] old failure')`);
    const batch=await recoverFailures(env.MOOVIBE_LIBRARY,['retry-budget']);
    const job={key:'retry-budget',type:'EMBED_MOVIE' as const,payload:{tmdb_id:8808}};
    for(let attempt=0;attempt<6;attempt++){db.exec(`UPDATE pipeline_jobs SET available_at=CURRENT_TIMESTAMP`);await processJob(env,job);}
    expect(await recoveryProgress(env.MOOVIBE_LIBRARY,batch.batch_id)).toMatchObject({completed:0,failed_again:1,pending:0});
    expect(db.prepare('SELECT status,attempts FROM pipeline_jobs').get()).toEqual({status:'error',attempts:5});
    expect(db.prepare('SELECT total,failed,successful FROM pipeline_attempt_totals').get()).toEqual({total:5,failed:5,successful:0});
    await recoverFailures(env.MOOVIBE_LIBRARY,['retry-budget']);
    expect(await recoveryProgress(env.MOOVIBE_LIBRARY,batch.batch_id)).toMatchObject({failed_again:1,pending:0});
  });
  it('requires explicit confirmation and authentication for recovery writes',async()=>{
    const {env}=makeEnv(db);env.ADMIN_TOKEN='admin';
    const url='https://worker.test/admin/failures';
    expect((await pipelineWorker.fetch(new Request(url,{method:'POST',body:'{}'}),env)).status).toBe(401);
    expect((await pipelineWorker.fetch(new Request(url,{method:'POST',headers:{authorization:'Bearer admin'},body:JSON.stringify({keys:['one']})}),env)).status).toBe(422);
    expect(db.prepare('SELECT COUNT(*) n FROM recovery_batches').get()).toEqual({n:0});
  });
  it('serializes INDEX and EMBED for the same movie without duplicating embeddings',async()=>{
    const {env}=makeEnv(db);
    db.exec(`INSERT INTO movies(tmdb_id,title,collection_status,enrichment_status,details_fetched_at) VALUES(8809,'Concurrent embedding','complete','complete',CURRENT_TIMESTAMP);
      INSERT INTO movie_enrichments(movie_id,model,schema_version) SELECT id,'test','v2' FROM movies WHERE tmdb_id=8809;
      INSERT INTO pipeline_jobs(job_key,type,payload_json) VALUES('index:8809:v1','INDEX_MOVIE','{"tmdb_id":8809}'),('embed:8809:movie-v1','EMBED_MOVIE','{"tmdb_id":8809}')`);
    const jobs=[{key:'index:8809:v1',type:'INDEX_MOVIE' as const,payload:{tmdb_id:8809}},{key:'embed:8809:movie-v1',type:'EMBED_MOVIE' as const,payload:{tmdb_id:8809}}];
    const outcomes=await Promise.all(jobs.map(j=>processJob(env,j)));expect(env.MOVIE_VECTORS.upsert).toHaveBeenCalledOnce();
    expect(outcomes.filter(o=>o.deferred)).toHaveLength(1);
    db.exec(`UPDATE pipeline_jobs SET available_at=CURRENT_TIMESTAMP WHERE status='queued'`);
    await Promise.all(jobs.map(j=>processJob(env,j)));expect(env.MOVIE_VECTORS.upsert).toHaveBeenCalledOnce();
    expect(db.prepare("SELECT COUNT(*) n FROM pipeline_jobs WHERE status='done'").get()).toEqual({n:2});
    expect(db.prepare(`SELECT COUNT(*) n FROM system_state WHERE key LIKE 'embedding-lock:%'`).get()).toEqual({n:0});
  });
  it('disabled local Queue admission keeps publishing but still honors the provider circuit',async()=>{
    const {env,sent}=makeEnv(db);env.QUEUE_LOCAL_ADMISSION_ENABLED='false';env.GROQ_CAPACITY_MODE='provider';
    await updatePipelineControl(env.MOOVIBE_LIBRARY,{historical_enabled:false,recent_enabled:false});
    db.exec(`UPDATE queue_transport SET day=date('now'),estimated_operations=9000;
      INSERT INTO pipeline_jobs(job_key,type,payload_json) VALUES('unregulated','EMBED_MOVIE','{"tmdb_id":8810}')`);
    expect(await schedule(env)).toMatchObject({ok:true,queue:'available'});expect(sent).toHaveLength(1);
    db.exec(`INSERT INTO pipeline_jobs(job_key,type,payload_json) VALUES('blocked','EMBED_MOVIE','{"tmdb_id":8811}');
      UPDATE queue_transport SET blocked_until=datetime('now','+1 day'),reason='QUEUE_FREE_TIER_10253'`);
    expect(await schedule(env)).toMatchObject({ok:false,queue:'limited'});expect(sent).toHaveLength(1);
  });
  it('lightweight minute cron repairs due jobs without creating discoveries',async()=>{
    const {env,sent}=makeEnv(db);db.exec(`INSERT INTO pipeline_jobs(job_key,type,payload_json) VALUES('embed:8804:movie-v1','EMBED_MOVIE','{"tmdb_id":8804}')`);
    vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-26T10:01:00Z'));
    let work:Promise<any>|undefined;pipelineWorker.scheduled({} as any,env,{waitUntil(p:Promise<any>){work=p;}} as any);await work;
    vi.useRealTimers();expect(sent).toHaveLength(1);expect(sent[0].type).toBe('EMBED_MOVIE');expect(db.prepare('SELECT COUNT(*) n FROM collection_queries').get()).toEqual({n:0});
  });
});
