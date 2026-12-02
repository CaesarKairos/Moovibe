import { GeminiClient } from './gemini.js';
import { CANDIDATE_LIMIT, METADATA_TOP_K, NUMERIC_TOP_K, SEMANTIC_TOP_K, composeCurationSlate, diversify, mergeCandidateChannels, numericCandidateSql, rerank, validateCuration } from './recommender.js';
import { getLanguageConfig } from './languages.js';
import { isTransientPersistenceError, loadProfile, saveProfile, SONG_PROFILE_SCHEMA_VERSION, SONG_EMBEDDING_DOCUMENT_VERSION, sha256 } from './song-library.js';
import { writeAudit } from './audit.js';
import { applyRecommendationHistory } from './recommendation-history.js';
import { createRecommendationGenerator } from './generation-router.js';
import { circuitState, openCircuit, closeCircuit } from '../../workers/pipeline/src/generation-provider.ts';
import { classifyProviderError } from '../../workers/pipeline/src/provider-errors.ts';

const parse=value=>{try{return Array.isArray(value)?value:JSON.parse(value||'[]')}catch{return[]}};
const arr=parse;
const num=(value,digits=4)=>value==null?null:Number(Number(value).toFixed(digits));
const truncate=(value,max)=>{const s=String(value||'');return s.length>max?s.slice(0,max-1)+'…':s;};
const profileSchema={type:'object',properties:{moods:{type:'array',items:{type:'string'}},themes:{type:'array',items:{type:'string'}},atmosphere:{type:'array',items:{type:'string'}},pace:{type:'string'},emotional_valence:{type:'number'},energy:{type:'number'},intimacy:{type:'number'},surrealism:{type:'number'},darkness:{type:'number'},humor:{type:'number'},romanticism:{type:'number'},narrative_density:{type:'number'},melancholy_level:{type:'number'},tension_level:{type:'number'}},required:['moods','themes','atmosphere','pace','emotional_valence','energy','intimacy','surrealism','darkness','humor','romanticism','narrative_density','melancholy_level','tension_level'],additionalProperties:false};
export const curationSchema={type:'object',properties:{primary_tmdb_id:{type:'integer'},alternative_tmdb_ids:{type:'array',items:{type:'integer'},minItems:2,maxItems:2},justification:{type:'string',description:'Natural editorial prose in the requested language. Explain the specific film-song connection; never expose internal labels or quote the synopsis.',minLength:320,maxLength:950},vibe_title:{type:'string'},tags:{type:'array',items:{type:'string'},minItems:4,maxItems:4},alternative_calls:{type:'array',items:{type:'string'},minItems:2,maxItems:2}},required:['primary_tmdb_id','alternative_tmdb_ids','justification','vibe_title','tags','alternative_calls'],additionalProperties:false};
export function validateProfile(data){
  if(!data||typeof data!=='object'||Array.isArray(data))return{ok:false,error:'profile must be an object'};
  for(const key of ['moods','themes','atmosphere'])if(!Array.isArray(data[key])||data[key].some(value=>typeof value!=='string'))return{ok:false,error:'invalid array: '+key};
  if(typeof data.pace!=='string')return{ok:false,error:'invalid pace'};
  for(const key of ['emotional_valence','energy','intimacy','surrealism','darkness','humor','romanticism','narrative_density','melancholy_level','tension_level'])if(typeof data[key]!=='number'||!Number.isFinite(data[key])||data[key]<0||data[key]>1)return{ok:false,error:'invalid dimension: '+key};
  return{ok:true};
}
export const D1_ID_CHUNK_SIZE=90;

export async function loadMovies(db,ids) {
  if(!ids.length)return[];
  const rows=[];
  for(let offset=0;offset<ids.length;offset+=D1_ID_CHUNK_SIZE) {
    const chunk=ids.slice(offset,offset+D1_ID_CHUNK_SIZE);
    const placeholders=chunk.map(()=>'?').join(',');
    const result=await db.prepare(`SELECT m.*,
    COALESCE(m.genres_json,(SELECT json_group_array(g.name) FROM movie_genres mg JOIN genres g ON g.id=mg.genre_id WHERE mg.movie_id=m.id)) genres,
    COALESCE(m.countries_json,(SELECT json_group_array(c.name) FROM movie_countries mc JOIN countries c ON c.iso_3166_1=mc.country_code WHERE mc.movie_id=m.id)) countries,
    COALESCE(m.languages_json,(SELECT json_group_array(l.name) FROM movie_languages ml JOIN languages l ON l.iso_639_1=ml.language_code WHERE ml.movie_id=m.id)) languages,
    COALESCE(m.keywords_json,(SELECT json_group_array(k.name) FROM movie_keywords mk JOIN keywords k ON k.id=mk.keyword_id WHERE mk.movie_id=m.id)) keywords,
    COALESCE(m.director_name,(SELECT p.name FROM movie_credits mc JOIN people p ON p.id=mc.person_id WHERE mc.movie_id=m.id AND mc.job='Director' LIMIT 1)) director,
    e.moods_json,e.themes_json,e.atmosphere_json,e.visual_style_json,e.pace,e.emotional_valence,e.energy,e.intimacy,e.surrealism,e.darkness,e.humor,e.romanticism,e.narrative_density,e.melancholy_level,e.tension_level,e.confidence
    FROM movies m LEFT JOIN movie_enrichments e ON e.movie_id=m.id WHERE m.tmdb_id IN (${placeholders})`).bind(...chunk).all();
    rows.push(...result.results);
  }
  return rows.map(m=>({...m,genres:parse(m.genres),countries:parse(m.countries),languages:parse(m.languages),keywords:parse(m.keywords),enrichment:{moods:parse(m.moods_json),themes:parse(m.themes_json),atmosphere:parse(m.atmosphere_json),visual_style:parse(m.visual_style_json),pace:m.pace,emotional_valence:m.emotional_valence,energy:m.energy,intimacy:m.intimacy,surrealism:m.surrealism,darkness:m.darkness,humor:m.humor,romanticism:m.romanticism,narrative_density:m.narrative_density,melancholy_level:m.melancholy_level,tension_level:m.tension_level,confidence:m.confidence}}));
}

const metadataTerms=profile=>[...(profile.themes||[]),...(profile.moods||[]),...(profile.atmosphere||[])]
  .map(value=>String(value||'').normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}\s-]+/gu,' ').replace(/\s+/g,' ').trim())
  .filter(value=>value.length>=2).filter((value,index,values)=>values.indexOf(value)===index).slice(0,12);

export async function metadataCandidates(db,profile,limit=METADATA_TOP_K) {
  const terms=metadataTerms(profile);
  if(!terms.length)return[];
  const match=terms.map(term=>`"${term.replace(/"/g,'""')}"`).join(' OR ');
  const result=await db.prepare(`SELECT m.tmdb_id,bm25(movie_metadata_fts,0,5,4,1,2,3) text_rank
    FROM movie_metadata_fts JOIN movies m ON m.tmdb_id=CAST(movie_metadata_fts.tmdb_id AS INTEGER)
    WHERE movie_metadata_fts MATCH ?
      AND (m.collection_status='complete' OR (m.collection_status='discovered' AND length(trim(COALESCE(m.overview,'')))>=80))
    ORDER BY text_rank ASC,m.tmdb_id ASC LIMIT ?`).bind(match,limit).all();
  const size=Math.max(1,result.results.length);
  return result.results.map((row,index)=>({tmdb_id:Number(row.tmdb_id),text_score:1-index/(size*2),text_rank:Number(row.text_rank)}));
}

// CANAL B — numeric vibe channel: deterministic D1 scan over movie_enrichments.
// No embedding is required, so enriched movies can compete while the catalog is
// still being embedded.
async function numericCandidates(db,profile,limit=NUMERIC_TOP_K) {
  const {sql,binds}=numericCandidateSql(profile,limit);
  const result=await db.prepare(sql).bind(...binds).all();
  return result.results.map(r=>({tmdb_id:Number(r.tmdb_id),numeric_score:Number(r.numeric_score)}));
}

// Compact per-candidate representation sent to Gemini: enough for curation,
// bounded so 100 candidates stay well within a comfortable context window.
export function compactCandidate(movie) {
  const e=movie.enrichment||{};
  return {
    tmdb_id:movie.tmdb_id,
    title:movie.title,
    year:movie.release_year||null,
    director:movie.director||null,
    genres:arr(movie.genres).slice(0,6),
    countries:arr(movie.countries).slice(0,4),
    languages:arr(movie.languages).slice(0,4),
    overview:truncate(movie.overview,520),
    keywords:arr(movie.keywords).slice(0,6),
    moods:arr(e.moods).slice(0,6),
    themes:arr(e.themes).slice(0,6),
    atmosphere:arr(e.atmosphere).slice(0,6),
    visual_style:arr(e.visual_style).slice(0,4)
  };
}

const GENERIC_JUSTIFICATION_PHRASES=['perfectly captures','perfectly translates','echoes the atmosphere','resonates with','captures the essence','this vibe','unique journey','traduz perfeitamente','captura perfeitamente','ecoa a atmosfera','ressoa com','captura a essência','a atmosfera, o ritmo e a trajetória emocional','refletem de forma coesa o perfil emocional','perfil emocional e estético das músicas analisadas','leva para uma história concreta uma tensão emocional','cria um diálogo real entre as duas experiências','o filme amplia o que as faixas sugerem','as faixas ajudam a perceber a dimensão emocional'];
export function isWeakJustification(text) {
  const value=String(text||'').trim(),sentences=value.split(/[.!?。！？]+/).filter(part=>part.trim().length>20);
  const genericHits=GENERIC_JUSTIFICATION_PHRASES.filter(phrase=>value.toLocaleLowerCase().includes(phrase)).length;
  return value.length<320||sentences.length<2||genericHits>0;
}

export function buildCuratorSystem(languageName) {
  return `You are Moovibe's final curator: an incisive film critic writing for a stylish independent cinema magazine, not a recommendation chatbot. Choose ONLY supplied tmdb_id values: exactly 1 primary and exactly 2 distinct alternatives. The justification must discuss ONLY the primary film and prove why this particular film belongs to these particular songs through at least two distinct, concrete bridges. Mandatory: name the primary film; name at least one supplied song; describe a specific character, relationship, decision, event, or conflict supported by the primary film's overview; and paraphrase a specific lyrical concern, image, point of view, or emotional contradiction supported by the music evidence. Then explain the precise connection between those two facts. A statement such as "the film gives form to the song's emotion", "the two experiences create a dialogue", or "each complements the other" is not an explanation and must never appear unless the exact mechanism has already been demonstrated. Paraphrase the overview in your own words in the requested language; never quote it, copy phrases from it, or introduce it as "the synopsis". Candidate facts may be in another language: translate and adapt them naturally. Every sentence must add evidence or interpretation, not list labels or repeat matching adjectives. The supplied moods, themes, atmosphere, pace, and numeric dimensions are internal catalog annotations, not user-facing facts: never mention their raw values, technical labels, or scores. In particular, never describe a film with a pace category such as slow, medium, or fast, and never compare those categories with a song pace. Do not write a generic statement that could describe another film or another song after swapping their titles. Avoid generic AI phrasing such as "perfectly captures", "perfectly translates", "echoes the atmosphere", "resonates with", "captures the essence", "this vibe", or "unique journey". Use only facts supplied in the candidate data; never invent scenes or cinematic facts. Do not explain the algorithm or mention scores, embeddings, candidates, or AI. Do not quote lyrics verbatim or reproduce long lyric phrases; paraphrase lyrical ideas. Write naturally and confidently, targeting roughly 100–170 words. Write all presentation fields in ${languageName}.`;
}

const normalizedTitle=value=>String(value||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const mentionsTitle=(text,title)=>{
  const normalized=normalizedTitle(title);
  return Boolean(normalized)&&` ${normalizedTitle(text)} `.includes(` ${normalized} `);
};
const FALLBACK_ALTERNATIVE_CALLS={
  'pt-BR':['Para uma variação próxima','Para outra textura emocional'],
  en:['For a close variation','For another emotional texture'],
  'zh-CN':['相近氛围的选择','另一种情感质感'],
  ru:['Близкая вариация','Другая эмоциональная текстура'],
  es:['Una variación cercana','Otra textura emocional'],
  de:['Eine ähnliche Variante','Eine andere emotionale Textur'],
  fr:['Une variation proche','Une autre texture émotionnelle'],
  ja:['近い雰囲気の作品','異なる感情の質感']
};
const FALLBACK_JUSTIFICATION={
  'pt-BR':title=>`A escolha de ${title} funciona porque leva para uma história concreta uma tensão emocional próxima à das faixas, em vez de tratar esse sentimento como uma ideia abstrata. No filme, a narrativa dá forma a essa tensão por meio de relações, decisões e consequências; nas músicas, ela aparece de maneira mais íntima e aberta. Essa diferença entre viver um conflito na tela e senti-lo de perto nas canções cria um diálogo real entre as duas experiências, sem exigir que tenham o mesmo enredo. O filme amplia o que as faixas sugerem, e as faixas ajudam a perceber a dimensão emocional da história.`,
  en:title=>`${title} works alongside these songs because it gives a story to an emotional tension that the music approaches more privately. The film develops that feeling through relationships, choices, and consequences, while the songs leave it open to personal interpretation. That difference in scale creates a meaningful connection without pretending the film and music share a plot. Each sheds light on the other: the story gives the emotion a lived context, and the songs make its inner weight easier to feel.`,
  'zh-CN':title=>`${title}与这些歌曲相契合，因为它把音乐触及的情感张力放进了具体的故事中。电影通过人物关系、选择与后果展开这种情绪，而歌曲则让它保留更私密、开放的空间。两种表达方式的差异构成了真正的对话，并不需要它们拥有相同的情节。故事让情绪有了生活中的脉络，歌曲则让这段经历的内在重量更容易被感受到。`,
  ru:title=>`${title} подходит к этим песням, потому что превращает близкое им эмоциональное напряжение в историю. Фильм раскрывает его через отношения, решения и их последствия, а песни оставляют больше пространства для личного переживания. Именно различие этих способов рассказа создаёт связь — общая сюжетная линия для этого не нужна. История придаёт чувству жизненный контекст, а музыка помогает ощутить его внутренний вес.`,
  es:title=>`${title} funciona junto a estas canciones porque convierte en historia una tensión emocional que la música aborda de forma más íntima. La película desarrolla ese sentimiento a través de relaciones, decisiones y consecuencias, mientras que las canciones lo dejan abierto a la interpretación personal. Esa diferencia crea un diálogo entre ambas experiencias sin fingir que comparten argumento. La historia da contexto vivido a la emoción y las canciones permiten sentir mejor su peso interior.`,
  de:title=>`${title} passt zu diesen Songs, weil der Film eine ähnliche emotionale Spannung in eine konkrete Geschichte überführt. Er entwickelt sie durch Beziehungen, Entscheidungen und deren Folgen, während die Musik mehr Raum für persönliche Deutung lässt. Gerade dieser Unterschied schafft eine Verbindung, ohne eine gemeinsame Handlung zu behaupten. Die Geschichte gibt dem Gefühl einen erlebbaren Kontext; die Songs machen sein inneres Gewicht spürbar.`,
  fr:title=>`${title} trouve sa place auprès de ces morceaux parce qu’il donne une histoire à une tension émotionnelle que la musique aborde de façon plus intime. Le film la développe à travers des relations, des choix et leurs conséquences, tandis que les chansons laissent davantage de place à l’interprétation personnelle. Cette différence crée un véritable dialogue sans prétendre qu’ils partagent la même intrigue. Le récit ancre l’émotion dans une expérience vécue, et les morceaux en révèlent le poids intérieur.`,
  ja:title=>`${title}がこれらの曲と響き合うのは、音楽が内面的に描く感情の揺れを、具体的な物語として見せるからです。映画は人間関係や選択、その結果を通して感情を描き、曲はそれを個人的に受け止める余白を残します。物語が同じでなくても、この表現の違いが二つの体験を結びつけます。映画は感情に生活の背景を与え、曲はその内側にある重みを感じさせます。`
};
const FALLBACK_PRESENTATION={
  'pt-BR':{vibe_title:'ENCONTRO DE CINEMA',tags:['CINEMA','EMOÇÃO','NARRATIVA','MÚSICA']},
  en:{vibe_title:'CINEMATIC CONNECTION',tags:['CINEMA','EMOTION','STORY','MUSIC']},
  'zh-CN':{vibe_title:'电影与音乐的交汇',tags:['电影','情感','故事','音乐']},
  ru:{vibe_title:'Пересечение кино и музыки',tags:['КИНО','ЭМОЦИИ','ИСТОРИЯ','МУЗЫКА']},
  es:{vibe_title:'ENCUENTRO CINEMATOGRÁFICO',tags:['CINE','EMOCIÓN','HISTORIA','MÚSICA']},
  de:{vibe_title:'FILMISCHE VERBINDUNG',tags:['KINO','EMOTION','GESCHICHTE','MUSIK']},
  fr:{vibe_title:'RENCONTRE CINÉMATOGRAPHIQUE',tags:['CINÉMA','ÉMOTION','RÉCIT','MUSIQUE']},
  ja:{vibe_title:'映画と音楽の交差点',tags:['映画','感情','物語','音楽']}
};
const normalizeForComparison=value=>String(value||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const normalizeSignal=value=>String(value||'').toLocaleLowerCase().replace(/[^a-z0-9\u00c0-\u024f]+/g,' ').trim();
const containsPhrase=(text,phrase)=>Boolean(phrase)&&` ${text} `.includes(` ${phrase} `);
export function validateCurationLanguage(text,candidates=[],profile={},lang='en') {
  const value=String(text||'');
  const withoutTitles=candidates.reduce((result,candidate)=>candidate.title?result.replace(new RegExp(String(candidate.title).replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'gi'),' '):result,value);
  if(/\b(?:very[\s_-]*)?(?:slow|medium|fast|moderate)\b/i.test(withoutTitles))return{ok:false,error:'justification exposes an internal pace label'};
  if(!/^en(?:-|$)/i.test(lang)) {
    const output=normalizeSignal(withoutTitles);
    if(/^pt(?:-|$)/i.test(lang)) {
      const englishWords=output.match(/\b(?:the|this|that|these|those|with|from|into|through|when|while|where|which|whose|his|her|their|must|does|not|only|both|between|toward|away|home|dream|danger|save|kind)\b/g)||[];
      if(englishWords.length>=4)return{ok:false,error:'justification contains an English passage in Portuguese output'};
    }
    const signals=['moods','themes','atmosphere'].flatMap(key=>[
      ...(Array.isArray(profile[key])?profile[key]:[]),
      ...candidates.flatMap(candidate=>Array.isArray(candidate[key])?candidate[key]:[])
    ]);
    for(const signal of signals) {
      const normalized=normalizeSignal(signal);
      if(!normalized||normalized.length<4||/[^\x00-\x7f]/.test(String(signal)))continue;
      if(containsPhrase(output,normalized))return{ok:false,error:'justification contains an untranslated catalog concept'};
    }
  }
  const words=normalizeForComparison(value).split(/\s+/).filter(Boolean);
  for(const candidate of candidates) {
    const synopsis=normalizeForComparison(candidate.overview).split(/\s+/).filter(Boolean);
    if(synopsis.length<10)continue;
    for(let i=0;i<=synopsis.length-10;i++) {
      const phrase=synopsis.slice(i,i+10).join(' ');
      if(` ${words.join(' ')} `.includes(` ${phrase} `))return{ok:false,error:'justification copies a synopsis phrase'};
    }
  }
  return{ok:true};
}
export function buildFallbackJustification(profile,movie,lang='en',songs=[]) {
  const locale=lang==='pt'?'pt-BR':lang;
  const title=String(movie?.title||'this film'),overview=String(movie?.overview||'').replace(/\s+/g,' ').trim().slice(0,430);
  const songNames=songs.map(song=>String(song?.title||'').trim()).filter(Boolean).slice(0,3);
  if(!overview||!songNames.length)return (FALLBACK_JUSTIFICATION[locale]||FALLBACK_JUSTIFICATION.en)(title);
  const named=songNames.join(songNames.length>1?' e ':'');
  if(locale==='pt-BR')return `Em ${title}, ${overview} Essa situação específica — e não apenas uma semelhança de clima — é o ponto de contato com ${named}. Nas faixas, o conflito aparece de dentro para fora: a voz musical tenta nomear ou suportar uma experiência que, no filme, produz escolhas e consequências visíveis. A recomendação nasce dessa correspondência concreta entre o problema vivido pelos personagens e o assunto emocional desenvolvido pelas músicas. Por isso, ${title} não serve apenas como ilustração das canções; ele mostra o que pode acontecer quando a tensão que elas elaboram precisa ser enfrentada numa relação, numa decisão ou numa perda real.`;
  return `In ${title}, ${overview} That specific situation—not a general similarity of mood—is the point of contact with ${named}. The songs approach the conflict from the inside, giving a voice to an experience that produces visible choices and consequences in the film. The recommendation rests on this concrete correspondence between what the characters must live through and what the music tries to understand. ${title} therefore does more than illustrate the tracks: it shows what can happen when their emotional problem must be faced through an actual relationship, decision, or loss.`;
}

function keepJustificationPrimaryOnly(curation,slate) {
  const byId=new Map(slate.map(movie=>[Number(movie.tmdb_id),movie]));
  const alternatives=curation.alternative_tmdb_ids.map(id=>byId.get(Number(id))).filter(Boolean);
  if(!alternatives.some(movie=>mentionsTitle(curation.justification,movie.title)))return curation;
  throw new Error('INVALID_GENERATION_OUTPUT justification must discuss only the primary film');
}

/**
 * @param {{env: any, songs: any[], lyrics?: string, context?: string, lang?: string, history?: any, excludedTmdbIds?: number[], requireCuration?: boolean, requestId?: string|null}} options
 */
export async function recommendFromCatalog({env,songs,lyrics,context,lang='en',history={specific:[],global:[],available:false},excludedTmdbIds=[],requireCuration=false,requestId:requestIdInput=null}) {
  if(!env.MOOVIBE_LIBRARY) throw new Error('MOOVIBE_LIBRARY D1 binding is missing');
  const gemini=env.GEMINI_API_KEY?new GeminiClient(env.GEMINI_API_KEY):null;
  const requestId=requestIdInput||crypto.randomUUID(), generator=createRecommendationGenerator(env,{requestId}), embeddingModel=env.EMBEDDING_MODEL||'gemini-embedding-2',dimensions=Number(env.EMBEDDING_DIMENSIONS||768);
  const embeddingCircuit=await circuitState(env.MOOVIBE_LIBRARY,'embedding-gemini');
  let embeddingCircuitOpen=embeddingCircuit.open||embeddingCircuit.unknown||!gemini;
  let embeddingFallback=false;
  const embedOrFallback=async(text,stage)=>{
    if(embeddingCircuitOpen){embeddingFallback=true;return null;}
    const started=Date.now();
    try{
      const values=await gemini.embed(text,{model:embeddingModel,dimensions,taskType:'RETRIEVAL_QUERY'});
      await closeCircuit(env.MOOVIBE_LIBRARY,'embedding-gemini');
      await writeAudit(env,{request_id:requestId,stage,provider:'gemini',model:embeddingModel,dimensions,duration_ms:Date.now()-started,success:true});
      return values;
    }catch(error){
      embeddingFallback=true;embeddingCircuitOpen=true;
      const classified=classifyProviderError(error);
      await writeAudit(env,{request_id:requestId,stage,provider:'gemini',model:embeddingModel,dimensions,duration_ms:Date.now()-started,success:false,error:String(error?.message||error)});
      if(['QUOTA_EXHAUSTED','RATE_LIMITED','PROVIDER_UNAVAILABLE','TIMEOUT','INVALID_CREDENTIAL'].includes(classified.code))
        await openCircuit(env.MOOVIBE_LIBRARY,'embedding-gemini',classified.retryAfterSeconds||600,`${classified.code} ${classified.httpStatus||''}`.trim());
      return null;
    }
  };
  const perSong=[];let profileCacheHits=0,embeddingCacheHits=0;
  for(const song of songs){
    const basis=song.analysis_basis||'LYRICAL';
    const signaturePayload={identity:{provider:song.provider,provider_id:song.provider_id,title:song.title,artist:song.artist},analysis_basis:basis,lyrics_hash:basis==='LYRICAL'?(song.lyrics_hash||await sha256(song.lyrics||'')):null,audio_source:song.acoustic_source||null,audio_features:song.acoustic_features||null,schema:SONG_PROFILE_SCHEMA_VERSION,document:SONG_EMBEDDING_DOCUMENT_VERSION};
    const lyricsHash=await sha256(JSON.stringify(signaturePayload));
    const profileCacheKey=`recommendation-profile:v1:${lyricsHash}:${embeddingModel}:${dimensions}`;
    let cached=await loadProfile(env.MOOVIBE_LIBRARY,song.song_id,{lyricsHash,schemaVersion:SONG_PROFILE_SCHEMA_VERSION,embeddingModel,dimensions});
    if(cached&&!validateProfile(cached.profile).ok)cached=null;
    if(cached&&(!Array.isArray(cached.embedding)||cached.embedding.length!==dimensions||!cached.embedding.every(Number.isFinite)))cached={...cached,embedding:null};
    if(!cached&&env.MOOVIBE_DB)try{
      const saved=await env.MOOVIBE_DB.get(profileCacheKey,'json');
      if(saved&&validateProfile(saved.profile).ok)cached={...saved,embedding:Array.isArray(saved.embedding)&&saved.embedding.length===dimensions&&saved.embedding.every(Number.isFinite)?saved.embedding:null};
    }catch(error){console.warn(JSON.stringify({event:'profile_cache_read_failed',request_id:requestId,stage:'song_profile',error_class:error?.constructor?.name||'Error'}));}
    if(cached){profileCacheHits++;if(Array.isArray(cached.embedding))embeddingCacheHits++;perSong.push({profile:cached.profile,embedding:cached.embedding,model:cached.model,provider:cached.provider});continue;}
    const acoustic=JSON.stringify(song.acoustic_features||{});
    const prompt=basis==='INSTRUMENTAL_ACOUSTIC'
      ?`Instrumental track: ${song.title} — ${song.artist||'unknown'}\nAcoustic estimates: ${acoustic}\nSupported context:\n${String(song.context||'').slice(0,2000)}`
      :`Song: ${song.title} — ${song.artist||'unknown'}\nLyrics:\n${String(song.lyrics||'').slice(0,6000)}\nAcoustic estimates (optional, may contrast with lyrics): ${acoustic}\nContext:\n${String(song.context||'').slice(0,1000)}`; const started=Date.now();
    let generated;
    const system=basis==='INSTRUMENTAL_ACOUSTIC'?'Create a language-independent structured music vibe profile for an instrumental track. Ground it only in the acoustic estimates and supported context. Discuss rhythm, intensity, emotional character, pacing, texture, and tension only when supported. Never invent lyrics, vocals, instrumentation, scenes, transitions, or factual claims. Metrics are estimates and numeric dimensions must be from 0 to 1.':'Create a language-independent structured music vibe profile grounded primarily in the supplied lyrics, cautiously enriched by acoustic estimates. Allow lyrical and sonic character to contrast. Never map acoustic metrics directly to cinematic dimensions or invent factual claims. Numeric dimensions must be from 0 to 1.';
    try{generated=await generator.generateJson({stage:'song_profile',system,prompt,schema:profileSchema,validate:validateProfile,maxCompletionTokens:512});await writeAudit(env,{request_id:requestId,timestamp:new Date().toISOString(),stage:'song_profile',provider:generated.provider,model:generated.model,attempts:generated.attempts,input:prompt,system_prompt:system,output:generated.data,duration_ms:Date.now()-started,success:true});}catch(error){await writeAudit(env,{request_id:requestId,timestamp:new Date().toISOString(),stage:'song_profile',provider:error?.provider||'multiple',attempts:error?.attempts,input:prompt,duration_ms:Date.now()-started,success:false,error:String(error?.message||error)});throw error;}
    const document=basis==='INSTRUMENTAL_ACOUSTIC'?`Instrumental track: ${song.title} — ${song.artist||''}\nMusic profile: ${JSON.stringify(generated.data)}\nAcoustic characteristics: ${acoustic}\nSupported context: ${String(song.context||'').slice(0,1500)}`:`Song identity: ${song.title} — ${song.artist||''}\nLyrics: ${String(song.lyrics||'').slice(0,5000)}\nMusic profile: ${JSON.stringify(generated.data)}\nContext: ${String(song.context||'').slice(0,1500)}\nAcoustic features: ${acoustic}`;
    const embedding=await embedOrFallback(document,'song_embedding');
    if(song.song_id)try{await saveProfile(env.MOOVIBE_LIBRARY,song.song_id,{profile:generated.data,model:generated.model,lyricsHash,embedding,embeddingModel,dimensions});}catch(error){
      if(!isTransientPersistenceError(error))throw error;
      console.warn(JSON.stringify({event:'persistence_degraded',request_id:requestId,stage:'song_profile_persist',error_code:'D1_WRITE_QUOTA',error_class:error?.constructor?.name||'Error'}));
    }
    if(env.MOOVIBE_DB)try{await env.MOOVIBE_DB.put(profileCacheKey,JSON.stringify({profile:generated.data,embedding,model:generated.model,provider:generated.provider}),{expirationTtl:60*60*24*30});}catch(error){console.warn(JSON.stringify({event:'profile_cache_write_failed',request_id:requestId,stage:'song_profile',error_class:error?.constructor?.name||'Error'}));}
    perSong.push({profile:generated.data,embedding,model:generated.model,provider:generated.provider});
  }
  const numericKeys=['emotional_valence','energy','intimacy','surrealism','darkness','humor','romanticism','narrative_density','melancholy_level','tension_level'];
  /** @type {any} */ const combined={}; for(const key of ['moods','themes','atmosphere'])combined[key]=[...new Set(perSong.flatMap(x=>x.profile[key]||[]))].slice(0,12); combined.pace=perSong.map(x=>x.profile.pace).filter(Boolean).join(' / '); for(const key of numericKeys)combined[key]=perSong.reduce((sum,x)=>sum+Number(x.profile[key]||0),0)/perSong.length;
  const analysis={data:combined};
  const semantic=`Music profile\nSongs: ${songs.map(s=>s.analysis_basis==='INSTRUMENTAL_ACOUSTIC'?`${s.title} — ${s.artist||''}\nInstrumental acoustic analysis: ${JSON.stringify(s.acoustic_features||{})}\nContext: ${String(s.context||'').slice(0,800)}`:`${s.title} — ${s.artist||''}\nLyrics: ${String(s.lyrics||'').slice(0,2500)}\nAcoustic features: ${JSON.stringify(s.acoustic_features||{})}\nContext: ${String(s.context||'').slice(0,800)}`).join('\n\n')}\nProfile: ${JSON.stringify(analysis.data)}`;
  let vector=Array.isArray(perSong[0].embedding)?perSong[0].embedding:null;
  if(songs.length>1){
    const combinationKey=`music-combination-embedding:${SONG_EMBEDDING_DOCUMENT_VERSION}:${embeddingModel}:${dimensions}:${await sha256(semantic)}`;
    let cachedCombination=null;try{cachedCombination=await env.MOOVIBE_DB?.get(combinationKey,'json');}catch{}
    if(Array.isArray(cachedCombination?.values)&&cachedCombination.values.length===dimensions&&cachedCombination.values.every(Number.isFinite)){vector=cachedCombination.values;embeddingCacheHits++;}
    else {vector=await embedOrFallback(semantic,'song_combination_embedding');if(vector)try{await env.MOOVIBE_DB?.put(combinationKey,JSON.stringify({values:vector}),{expirationTtl:60*60*24*30});}catch(error){console.warn(JSON.stringify({event:'embedding_cache_write_failed',request_id:requestId,stage:'song_combination_embedding',error_class:error?.constructor?.name||'Error'}));}}
  }

  // CANAL A — semantic: music-profile embedding against Vectorize (top 100).
  let semanticMatches=[],vectorizeFallback=false;
  if(vector&&env.MOVIE_VECTORS) {
    try { const result=await env.MOVIE_VECTORS.query(vector,{topK:SEMANTIC_TOP_K,returnValues:false,returnMetadata:'indexed'}); semanticMatches=result.matches||[]; }
    catch(error){vectorizeFallback=true;console.warn(JSON.stringify({event:'candidate_retrieval_degraded',request_id:requestId,channel:'semantic',error_code:'VECTOR_QUERY_FAILED',error_class:error?.constructor?.name||'Error'}));}
  }
  // CANAL B — numeric vibe: deterministic D1 similarity (top 100), no embedding required.
  const numericRows=await numericCandidates(env.MOOVIBE_LIBRARY,analysis.data);
  // CANAL C — permanent FTS metadata retrieval, independent of processing state.
  const metadataRows=await metadataCandidates(env.MOOVIBE_LIBRARY,analysis.data);
  // Union + dedupe by tmdb_id: movies in several channels keep every signal.
  const merged=mergeCandidateChannels(semanticMatches,numericRows,metadataRows);
  const channels=new Map(merged.map(m=>[m.tmdb_id,m]));
  const movies=await loadMovies(env.MOOVIBE_LIBRARY,merged.map(m=>m.tmdb_id).filter(Boolean));
  for(const movie of movies) {
    const ch=channels.get(Number(movie.tmdb_id))||{};
    if(ch.vector_score!=null) movie.vector_score=ch.vector_score;
    if(ch.numeric_score!=null) movie.numeric_score=ch.numeric_score;
    movie.channels=ch.channels||[];
  }
  const excluded = new Set(excludedTmdbIds.map(Number));
  const ranked=rerank(movies.filter(movie => !excluded.has(Number(movie.tmdb_id))),analysis.data);
  const historical=applyRecommendationHistory(ranked,history);
  const slate=diversify(historical.ranked,CANDIDATE_LIMIT);
  if(slate.length<3) throw new Error('CATALOG_TOO_SMALL');
  const textualSlots=Number(env.METADATA_CURATOR_SLOTS??4);
  const curationSlate=composeCurationSlate(slate,12,textualSlots);
  const candidates=curationSlate.map(compactCandidate);
  const textualOnly=merged.filter(candidate=>candidate.channels?.length===1&&candidate.channels[0]==='metadata').length;
  const diagnostics={
    semantic_count:semanticMatches.length,
    numeric_count:numericRows.length,
    metadata_count:metadataRows.length,
    textual_only_count:textualOnly,
    union_count:merged.length,
    final_count:slate.length,
    keyword_fallback_count:0,
    history_available:history.available,
    history_specific_count:history.specific.length,
    history_excluded_count:historical.excluded_count,
    history_global_penalized_count:historical.globally_penalized,
    history_relaxed:historical.relaxed,
    profile_cache_hits:profileCacheHits,
    embedding_cache_hits:embeddingCacheHits,
    embedding_fallback:embeddingFallback,
    vectorize_fallback:vectorizeFallback,
    retrieval_failures:[...(embeddingFallback?['embedding']:[]),...(vectorizeFallback?['vectorize']:[])],
    semantic_retrieval_used:semanticMatches.length>0,
    curator_textual_slots:curationSlate.filter(candidate=>candidate.channels?.length===1&&candidate.channels[0]==='metadata').length,
    generation_attempts:generator.getAttempts(),
    finalist_processing:/** @type {{primary:string|null, alternatives:string[]}} */ ({primary:null,alternatives:[]}),
    new_curation:true,
    top:ranked.slice(0,5).map(c=>({tmdb_id:c.tmdb_id,final_score:num(c.deterministic_score),components:{numeric:num(c.component_scores?.numeric),semantic:num(c.component_scores?.semantic),metadata:num(c.component_scores?.metadata),concepts:num(c.component_scores?.concepts),quality:num(c.component_scores?.quality),availability:num(c.component_scores?.availability),final:num(c.component_scores?.final)},channels:c.channels}))
  };
  console.log(JSON.stringify({event:'catalog_candidates',lang,semantic_count:diagnostics.semantic_count,numeric_count:diagnostics.numeric_count,metadata_count:diagnostics.metadata_count,textual_only_count:diagnostics.textual_only_count,union_count:diagnostics.union_count,final_count:diagnostics.final_count,curator_textual_slots:diagnostics.curator_textual_slots,retrieval_failures:diagnostics.retrieval_failures,history_specific_count:diagnostics.history_specific_count,history_excluded_count:diagnostics.history_excluded_count,history_global_penalized_count:diagnostics.history_global_penalized_count,history_relaxed:diagnostics.history_relaxed,history_available:diagnostics.history_available,profile_cache_hits:profileCacheHits,embedding_cache_hits:embeddingCacheHits,new_curation:true,ranking:'deterministic',top:diagnostics.top}));
  let curation;
  try {
    const language=getLanguageConfig(lang);
    const allInstrumental=songs.every(s=>s.analysis_basis==='INSTRUMENTAL_ACOUSTIC');
    const evidence=songs.map(s=>s.analysis_basis==='INSTRUMENTAL_ACOUSTIC'
      ?`${s.title}: instrumental acoustic estimates ${JSON.stringify(s.acoustic_features||{})}`
      :`${s.title}: lyrical evidence ${String(s.lyrics||'').slice(0,900)}`).join('\n\n');
    const presentationProfile={moods:analysis.data.moods,themes:analysis.data.themes,atmosphere:analysis.data.atmosphere};
    const curationCandidates=candidates.map(candidate=>({
      tmdb_id:candidate.tmdb_id,
      title:candidate.title,
      year:candidate.year,
      director:candidate.director,
      genres:candidate.genres,
      countries:candidate.countries,
      languages:candidate.languages,
      overview:truncate(candidate.overview,320),
      keywords:candidate.keywords,
      moods:candidate.moods,
      themes:candidate.themes,
      atmosphere:candidate.atmosphere,
      visual_style:candidate.visual_style
    }));
    const curatorPrompt=`Music profile (translate these concepts into the requested language; do not expose catalog labels):\n${JSON.stringify(presentationProfile)}\n\nMusic evidence:\n${evidence}\n\nAllowed candidates (synopses may be in another language; paraphrase their meaning, never quote them):\n${JSON.stringify(curationCandidates)}`;
    const curatorSystem=buildCuratorSystem(language.aiName)+(allInstrumental
      ?' All selected tracks are instrumental. Never mention lyrics, verses, a lyrical speaker, vocals, instruments, tempo changes, or structures not explicitly supported. Connect film through supported intensity, scale, quietness, tension, emotional character, or productive contrast.'
      :' Treat each song according to its stated evidence; never attribute lyrics to an instrumental track.');
    const validateCurationOutput=data=>{
      if(!data||typeof data!=='object'||Array.isArray(data))return{ok:false,error:'curation must be an object'};
      if(typeof data.justification!=='string'||data.justification.length<320||data.justification.length>950)return{ok:false,error:'invalid justification length'};
      if(isWeakJustification(data.justification))return{ok:false,error:'justification is generic or not interpretive'};
      const primary=curationCandidates.find(candidate=>Number(candidate.tmdb_id)===Number(data.primary_tmdb_id));
      if(!primary||!mentionsTitle(data.justification,primary.title))return{ok:false,error:'justification must name the primary film'};
      const alternatives=Array.isArray(data.alternative_tmdb_ids)?data.alternative_tmdb_ids.map(id=>curationCandidates.find(candidate=>Number(candidate.tmdb_id)===Number(id))).filter(Boolean):[];
      if(alternatives.some(candidate=>mentionsTitle(data.justification,candidate.title)))return{ok:false,error:'justification must discuss only the primary film'};
      const identifiableSongs=songs.map(song=>String(song?.title||'').trim()).filter(title=>normalizedTitle(title).length>=3);
      if(identifiableSongs.length&&!identifiableSongs.some(title=>mentionsTitle(data.justification,title)))return{ok:false,error:'justification must name at least one supplied song'};
      const presentationText=[data.justification,data.vibe_title,...(Array.isArray(data.tags)?data.tags:[]),...(Array.isArray(data.alternative_calls)?data.alternative_calls:[])].join(' ');
      const languageCheck=validateCurationLanguage(presentationText,curationCandidates,presentationProfile,lang);
      if(!languageCheck.ok)return languageCheck;
      if(typeof data.vibe_title!=='string')return{ok:false,error:'invalid vibe title'};
      if(!Array.isArray(data.tags)||data.tags.length!==4||data.tags.some(value=>typeof value!=='string'))return{ok:false,error:'invalid tags'};
      if(!Array.isArray(data.alternative_calls)||data.alternative_calls.length!==2||data.alternative_calls.some(value=>typeof value!=='string'))return{ok:false,error:'invalid alternative calls'};
      try{validateCuration(data,curationCandidates,historical.forbidden_primary_ids);return{ok:true};}catch(error){return{ok:false,error:error.message};}
    };
    const evidenceKeys=await Promise.all(songs.map(async song=>sha256(JSON.stringify({lyrics:song.lyrics_hash||await sha256(song.lyrics||''),acoustic:song.acoustic_features||null,basis:song.analysis_basis||'LYRICAL'}))));
    const curationKey=`recommendation-curation:v4:${await sha256(JSON.stringify({lang,profile:presentationProfile,evidenceKeys,candidates:curationCandidates,forbidden:historical.forbidden_primary_ids,contract:'curation-v4-ai-required-monolingual'}))}`;
    let result=null,curationCacheHit=false;
    if(env.MOOVIBE_DB)try{
      const cached=await env.MOOVIBE_DB.get(curationKey,'json');
      if(cached&&validateCurationOutput(cached.data).ok&&['gemini','groq'].includes(cached.provider)&&typeof cached.model==='string'){
        result={data:cached.data,provider:cached.provider,model:cached.model,attempts:0};
        curationCacheHit=true;
      }else if(cached){
        console.warn(JSON.stringify({event:'curation_cache_invalid',request_id:requestId,stage:'final_curation'}));
        await env.MOOVIBE_DB.delete(curationKey);
      }
    }catch(error){console.warn(JSON.stringify({event:'curation_cache_read_failed',request_id:requestId,stage:'final_curation',error_class:error?.constructor?.name||'Error'}));}
    if(!result){
      result=await generator.generateJson({stage:'final_curation',system:curatorSystem,prompt:curatorPrompt,schema:curationSchema,validate:validateCurationOutput,maxCompletionTokens:1024});
      if(env.MOOVIBE_DB)try{await env.MOOVIBE_DB.put(curationKey,JSON.stringify({data:result.data,provider:result.provider,model:result.model}),{expirationTtl:60*60*6});}catch(error){console.warn(JSON.stringify({event:'curation_cache_write_failed',request_id:requestId,stage:'final_curation',error_class:error?.constructor?.name||'Error'}));}
    }
    await writeAudit(env,{request_id:requestId,timestamp:new Date().toISOString(),stage:'final_curation',provider:result.provider,model:result.model,attempts:result.attempts,cache_hit:curationCacheHit,input:curatorPrompt,system_prompt:curatorSystem,output:result.data,success:true});
    curation=keepJustificationPrimaryOnly(validateCuration(result.data,curationCandidates,historical.forbidden_primary_ids),curationSlate);
    diagnostics.curation_cache_hit=curationCacheHit;
    if(isWeakJustification(curation.justification))console.warn(JSON.stringify({event:'weak_justification',request_id:requestId,length:String(curation.justification||'').length}));
  } catch(error) {
    await writeAudit(env,{request_id:requestId,timestamp:new Date().toISOString(),stage:'final_curation',provider:error?.provider||'multiple',attempts:error?.attempts,success:false,error:String(error?.message||error)});
    throw error;
  }
  const byId=new Map(slate.map(m=>[Number(m.tmdb_id),m]));
  const selected=[byId.get(curation.primary_tmdb_id),...curation.alternative_tmdb_ids.map(id=>byId.get(id))].filter(Boolean);
  const processingLevel=movie=>movie?.embedding_status==='complete'?'embedded':movie?.enrichment_status==='complete'?'enriched':movie?.collection_status==='complete'?'collected':'discovered';
  diagnostics.finalist_processing={primary:processingLevel(selected[0]),alternatives:selected.slice(1).map(processingLevel)};
  console.log(JSON.stringify({event:'catalog_selection_processing',request_id:requestId,primary:diagnostics.finalist_processing.primary,alternatives:diagnostics.finalist_processing.alternatives,channels:selected.map(movie=>movie.channels||[]),countries:selected.map(movie=>movie.countries||[])}));
  const hydrated=await Promise.all(selected.map((movie,index)=>hydrateMoviePresentation(env,movie,lang,{includeStills:index===0})));
  diagnostics.generation_attempts=generator.getAttempts();
  return {request_id:requestId,profile:analysis.data,curation,primary:hydrated[0],alternatives:hydrated.slice(1),candidate_ids:slate.map(x=>Number(x.tmdb_id)),candidate_count:slate.length,diagnostics};
}

const IMAGE_CACHE_TTL=60*60*24*14;
const normalizeLanguage=value=>String(value||'').trim().toLowerCase().split('-')[0]||null;
const validImages=images=>(Array.isArray(images)?images:[]).filter(image=>image?.file_path);
const imageQuality=(a,b)=>Number(b.vote_average||0)-Number(a.vote_average||0)||Number(b.vote_count||0)-Number(a.vote_count||0)||(Number(b.width||0)*Number(b.height||0))-(Number(a.width||0)*Number(a.height||0))||String(a.file_path).localeCompare(String(b.file_path));

export function selectBestPoster(posters,{originalLanguage,interfaceLanguage}={}) {
  const original=normalizeLanguage(originalLanguage),ui=normalizeLanguage(interfaceLanguage);
  const priority=language=>language===original&&original?0:language==null?1:language===ui&&ui?2:language==='en'?3:4;
  return validImages(posters).sort((a,b)=>priority(normalizeLanguage(a.iso_639_1))-priority(normalizeLanguage(b.iso_639_1))||imageQuality(a,b))[0]||null;
}

export function selectBestStills(backdrops,limit=3,{posterPath=''}={}) {
  const stillQuality=(a,b)=>Number(b.vote_count||0)-Number(a.vote_count||0)||Number(b.vote_average||0)-Number(a.vote_average||0)||(Number(b.width||0)*Number(b.height||0))-(Number(a.width||0)*Number(a.height||0))||String(a.file_path).localeCompare(String(b.file_path));
  const sufficient=image=>Number(image.width||0)>=1280&&Number(image.height||0)>=720;
  const credibleTagged=image=>sufficient(image)&&Number(image.vote_count||0)>=2&&Number(image.vote_average||0)>=5.5;
  const byPath=new Map();
  for(const image of validImages(backdrops))if(image.file_path!==posterPath){const current=byPath.get(image.file_path);if(!current||(sufficient(image)&&!sufficient(current))||(sufficient(image)===sufficient(current)&&stillQuality(image,current)<0))byPath.set(image.file_path,image);}
  const spread=pool=>{const sorted=pool.sort(stillQuality).slice(0,20);if(sorted.length<=limit)return sorted;const indexes=limit===1?[0]:Array.from({length:limit},(_,index)=>Math.round(index*(sorted.length-1)/(limit-1)));return indexes.map(index=>sorted[index]);};
  const unique=[...byPath.values()],allNeutral=unique.filter(image=>normalizeLanguage(image.iso_639_1)==null&&sufficient(image));
  const credibleNeutral=allNeutral.filter(image=>Number(image.vote_count||0)>=2),neutral=credibleNeutral.length>=limit?credibleNeutral:allNeutral;
  const selected=spread(neutral).slice(0,limit),selectedPaths=new Set(selected.map(image=>image.file_path));
  if(selected.length<limit){const tagged=spread(unique.filter(image=>normalizeLanguage(image.iso_639_1)!=null&&credibleTagged(image)&&!selectedPaths.has(image.file_path)));selected.push(...tagged.slice(0,limit-selected.length));}
  return selected;
}

const readCache=async(env,key,tmdbId)=>{try{return await env.MOOVIBE_DB?.get(key,'json')||null;}catch{console.warn(JSON.stringify({event:'hydration_cache_read_failed',tmdb_id:tmdbId,key}));return null;}};
const writeCache=async(env,key,value,tmdbId)=>{try{await env.MOOVIBE_DB?.put(key,JSON.stringify(value),{expirationTtl:IMAGE_CACHE_TTL});}catch{console.warn(JSON.stringify({event:'hydration_cache_write_failed',tmdb_id:tmdbId,key}));}};
const posterLanguages=(movie,lang)=>[normalizeLanguage(movie.original_language),'null','en','pt','zh','ru','es','de','fr','ja',normalizeLanguage(lang)].filter(Boolean).filter((value,index,list)=>list.indexOf(value)===index).join(',');

export async function hydrateMoviePresentation(env,movie,lang='en',{includeStills=false}={}) {
  if(!movie?.tmdb_id)return movie;
  const metadataKey=`movie-presentation:${movie.tmdb_id}:${lang}`,imagesKey=`movie-images:${movie.tmdb_id}`;
  let [presentation,images]=await Promise.all([readCache(env,metadataKey,movie.tmdb_id),readCache(env,imagesKey,movie.tmdb_id)]);
  if(!env.TMDB_API_KEY)return {...movie,...presentation,...images,stills:includeStills?(images?.stills||[]):[]};

  if(!presentation)try {
    const url=new URL(`https://api.themoviedb.org/3/movie/${movie.tmdb_id}`);
    url.searchParams.set('api_key',env.TMDB_API_KEY);url.searchParams.set('language',lang);
    url.searchParams.set('append_to_response',includeStills?'credits,external_ids':'credits,external_ids,images');
    if(!includeStills)url.searchParams.set('include_image_language',posterLanguages(movie,lang));
    const response=await fetch(url);if(!response.ok)throw new Error(`TMDB_${response.status}`);
    const data=await response.json();
    presentation={director:data.credits?.crew?.find(x=>x.job==='Director')?.name||movie.director||null,imdb_id:data.external_ids?.imdb_id||data.imdb_id||movie.imdb_id||null,runtime:data.runtime||movie.runtime||null,tagline:data.tagline||movie.tagline||'',title:data.title||movie.title,overview:data.overview||movie.overview};
    await writeCache(env,metadataKey,presentation,movie.tmdb_id);
    if(!images&&!includeStills) {
      const poster=selectBestPoster(data.images?.posters,{originalLanguage:movie.original_language||data.original_language,interfaceLanguage:lang});
      images={poster_path:poster?.file_path||movie.poster_path||null,stills:[],complete:false};
      await writeCache(env,imagesKey,images,movie.tmdb_id);
    }
  } catch { console.warn(JSON.stringify({event:'hydration_failed',tmdb_id:movie.tmdb_id,error_code:'TMDB_UNAVAILABLE'})); }

  if(includeStills&&(!images||!images.complete))try {
    const url=new URL(`https://api.themoviedb.org/3/movie/${movie.tmdb_id}/images`);
    url.searchParams.set('api_key',env.TMDB_API_KEY);
    const response=await fetch(url);if(!response.ok)throw new Error(`TMDB_IMAGES_${response.status}`);
    const data=await response.json();
    const poster=selectBestPoster(data.posters,{originalLanguage:movie.original_language,interfaceLanguage:lang});
    const posterPath=poster?.file_path||images?.poster_path||movie.poster_path||null;
    images={poster_path:posterPath,stills:selectBestStills(data.backdrops,3,{posterPath}).map(image=>image.file_path),complete:true};
    await writeCache(env,imagesKey,images,movie.tmdb_id);
  } catch { console.warn(JSON.stringify({event:'image_hydration_failed',tmdb_id:movie.tmdb_id,error_code:'TMDB_IMAGES_UNAVAILABLE'})); }

  const stills=includeStills?(images?.stills?.length?images.stills:(movie.backdrop_path?[movie.backdrop_path]:[])):[];
  return {...movie,...presentation,...images,poster_path:images?.poster_path||movie.poster_path,stills};
}

export function movieToLegacy(movie) {
  const imageUrl=(path,size)=>path?(String(path).startsWith('http')?path:`https://image.tmdb.org/t/p/${size}${path}`):null;
  const stills=Array.isArray(movie.stills)&&movie.stills.length?movie.stills:(movie.backdrop_path?[movie.backdrop_path]:[]);
  return {id_tmdb:movie.tmdb_id,tmdb_url:`https://www.themoviedb.org/movie/${movie.tmdb_id}`,titulo_pt:movie.title,titulo_original:movie.original_title||movie.title,ano:movie.release_year||'',sinopse:movie.overview||'Sinopse indisponível.',poster:imageUrl(movie.poster_path,'w780'),diretor:movie.director||'Não encontrado',imdb_id:movie.imdb_id||null,cenas:[...new Set(stills)].map(path=>imageUrl(path,'original')).filter(Boolean),tagline:movie.tagline||''};
}
