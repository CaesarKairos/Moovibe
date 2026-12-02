/**
 * Moovibe - Cloudflare Pages Function
 * Lógica espelhada de app.py (Python → JavaScript)
 */

import { LRCLIB_URL, LRCLIB_GET_URL, LRCLIB_SEARCH_URL, lrclibHeaders, lrclibThrottle } from './_lib/lrclib.js';
import { recommendFromCatalog, movieToLegacy } from './_lib/catalog.js';
import { musicHistoryKey,readRecommendationHistory } from './_lib/recommendation-history.js';
import { selectBestTrack } from './_lib/music-match.js';
import { canonicalSongKey,ensureSong,findSong, persistLyricsBestEffort, validateUserLyrics } from './_lib/song-library.js';
import { getLanguageConfig, normalizeLanguage } from './_lib/languages.js';
import { resolveCanonicalSong,selectGeniusHit,selectLyricsMatch } from './_lib/song-identity.js';
import { formatLyricsPreview } from './_lib/lyrics-preview.js';
import { getCachedAudioFeatures, hasSufficientAudioFeatures } from './_lib/reccobeats.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const TMDB_BUSCA_URL = 'https://api.themoviedb.org/3/search/movie';
const TMDB_BASE_URL = 'https://api.themoviedb.org/3/movie';
const WIKIPEDIA_PT_API = 'https://pt.wikipedia.org/api/rest_v1/page/summary/';
const WIKIPEDIA_EN_API = 'https://en.wikipedia.org/api/rest_v1/page/summary/';
const GENIUS_BASE_URL = 'https://api.genius.com';
const GENIUS_SEARCH_URL = `${GENIUS_BASE_URL}/search`;
const GENIUS_SONGS_URL = `${GENIUS_BASE_URL}/songs`;
const DUCKDUCKGO_URL = 'https://api.duckduckgo.com/';
const MOOVIBE_VERSION = '1.0';
const MOOVIBE_USER_AGENT = `Moovibe/${MOOVIBE_VERSION} (mailto:cesarbatistasantos08@gmail.com)`;

// Modelo OpenRouter free (atualizado periodicamente)
// Verifique filtro :free em https://openrouter.ai/models
// IMPORTANTE: "openrouter/free" é o auto-router oficial do OpenRouter e sempre seleciona
// automaticamente um modelo gratuito disponível no momento da chamada, evitando quebras
// quando IDs :free são descontinuados. Isso garante custo zero sempre (nunca cai para um
// modelo pago). Se no futuro quiser fixar um modelo específico por controle de qualidade,
// confira antes a lista atual em openrouter.ai/models com o filtro Price = Free, pois IDs
// hardcoded podem ser descontinuados sem aviso.
const OPENROUTER_MODEL = 'openrouter/free';

const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function slugify(texto) {
  if (!texto) return '';
  let slug = texto.toLowerCase();
  slug = slug.replace(/ & /g, ' e ');
  slug = slug.replace(/ \/ /g, ' ');
  slug = slug.replace(/[áàâãäå]/g, 'a');
  slug = slug.replace(/[éèêë]/g, 'e');
  slug = slug.replace(/[íìîï]/g, 'i');
  slug = slug.replace(/[óòôõö]/g, 'o');
  slug = slug.replace(/[úùûü]/g, 'u');
  slug = slug.replace(/[ç]/g, 'c');
  slug = slug.replace(/[ñ]/g, 'n');
  slug = slug.replace(/[^a-z0-9\s-]/g, '');
  slug = slug.replace(/[\s]+/g, '-');
  slug = slug.replace(/-+/g, '-');
  slug = slug.replace(/^-+|-+$/g, '');
  return slug;
}

function limparTermoMusica(termo) {
  if (!termo) return termo;
  let t = termo;
  t = t.replace(/\(\d{4}\)/g, '');
  t = t.replace(/\[\d{4}\]/g, '');
  t = t.replace(/\([^)]*(?:official|music\s*video|remaster|remastered|audio|lyric|video|visualizer|live|feat\.?|ft\.?|prod\.?|explicit|clean|edit|version|4k|hd|360|clip|single|lyrics|audio|official\s*audio)[^)]*\)/gi, '');
  t = t.replace(/\[[^\]]*(?:official|music\s*video|remaster|remastered|audio|lyric|video|visualizer|live|feat\.?|ft\.?|prod\.?|explicit|clean|edit|version|4k|hd|360|clip|single|lyrics|audio|official\s*audio)[^\]]*\]/gi, '');
  t = t.replace(/\s+(?:feat\.?|ft\.?)\..*$/i, '');
  t = t.replace(/\s+[\(\[].*?(?:feat\.?|ft\.?).*?[\)\]]/gi, '');
  return t.trim();
}

function sanitizarTituloFilme(titulo) {
  if (!titulo || typeof titulo !== 'string') return '';
  let t = titulo.trim();
  t = t.replace(/\s+(?:19|20)\d{2}\s*$/, '');
  t = t.replace(/\s*[\(\[]\s*(?:19|20)\d{2}\s*[\)\]]\s*$/, '');
  t = t.replace(/\s*[-–—]\s*(?:19|20)\d{2}\s*$/, '');
  return t.trim();
}

function extrairJSON(texto) {
  if (!texto || typeof texto !== 'string') return null;
  const Limpo = texto.replace(/```json/g, '').replace(/```/g, '').trim();
  const match = Limpo.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      return JSON.parse(match[0]);
    } catch (e) {
      console.error('[OPENROUTER] Regex JSON parse falhou:', e);
    }
  }
  return null;
}

function extrairQuotesDaLetra(letra, maxQuotes = 3) {
  if (!letra || typeof letra !== 'string') return [];
  const linhas = letra.split('\n');
  const quotes = [];
  const estruturas = /^\[.*?\]$|^\(.*?\)$|^[A-Za-z\s]+:$|^---.*?---$/i;
  for (const linha of linhas) {
    const limpa = linha.trim();
    if (!limpa) continue;
    if (estruturas.test(limpa)) continue;
    if (limpa.length < 15 || limpa.length > 120) continue;
    quotes.push(limpa);
    if (quotes.length >= maxQuotes) break;
  }
  return quotes;
}

function extrairDuasPrimeirasFrases(texto) {
  if (!texto) return '';
  const textoLimpo = texto.replace(/\s+/g, ' ').trim();
  const frases = textoLimpo.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (frases.length >= 2) return `${frases[0]} ${frases[1]}`;
  if (frases.length === 1) return frases[0];
  return textoLimpo.substring(0, 500);
}

function validarContexto(texto, letra) {
  if (!texto || typeof texto !== 'string') return false;
  if (!letra || typeof letra !== 'string') return true;
  const trechoLetra = letra.replace(/\s+/g, ' ').trim().substring(0, 180);
  const trechoContexto = texto.replace(/\s+/g, ' ').trim().substring(0, 180);
  if (trechoContexto === trechoLetra) return false;
  if (/\b(lyrics|letra)\b/i.test(texto)) return false;
  if (/\[.*?\]|\(.*?\)/.test(texto)) return false;
  return true;
}

function extrairDiretorWikipedia(extract) {
  if (!extract) return 'Disponível na Wikipédia';
  const matchPT = extract.match(/(?:dirigido\s+por|dire[cç][aã]o\s+(?:de\s+)?|diretor[:\s]+)\s+([A-ZÀ-Ú][A-Za-zÀ-Ú0-9'\-\s]+?)(?=(?:,|\.|\s+e\s+|\s+\(|\s*$))/i);
  if (matchPT) {
    let nome = matchPT[1].trim();
    nome = nome.replace(/\s+e\s+.*$/, '').trim();
    if (nome.length > 2) return nome;
  }
  const matchEN = extract.match(/(?:directed\s+by|director[:\s]+)\s+([A-Z][A-Za-z0-9'\-\s]+?)(?=(?:,|\.|\s+and\s+|\s+\(|\s*$))/i);
  if (matchEN) {
    let nome = matchEN[1].trim();
    nome = nome.replace(/\s+and\s+.*$/, '').trim();
    if (nome.length > 2) return nome;
  }
  return 'Disponível na Wikipédia';
}

async function buscarBrave(query, origem = '') {
  try {
    const url = `https://search.brave.com/search?q=${encodeURIComponent(query)}`;
    const resp = await fetch(url, {
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
      },
    });
    if (!resp.ok) {
      const errorText = await resp.text().catch(() => 'Unknown error');
      console.error(`[BRAVE] Falhou com status ${resp.status}:`, errorText.substring(0, 300));
      return null;
    }
    const html = await resp.text();
    // Flag 's' (dotAll) garante que blocos <script>/<style> quebrados em várias
    // linhas sejam removidos por completo em vez de vazar HTML/CSS/JS cru.
    let texto = html.replace(/<script[^>]*>.*?<\/script>/gis, '');
    texto = texto.replace(/<style[^>]*>.*?<\/style>/gis, '');
    texto = texto.replace(/<[^>]+>/g, '');
    texto = texto.replace(/\s+/g, ' ').trim();
    texto = texto.substring(0, 5000);
    // Trava de segurança: se ainda houver sinais fortes de markup residual,
    // rejeita o texto e deixa o pipeline seguir pra próxima camada.
    const marcadoresResiduais = [
      '@font-face',
      'usestrict',
      'cdn.search.brave.com',
      '_app/immutable',
      'format("woff2',
      'unicode-range:',
    ];
    const temMarcadorResidual = marcadoresResiduais.some((m) => texto.includes(m));
    const densidadeCaracteres = (texto.match(/[{};]/g) || []).length / Math.max(1, texto.length);
    if (texto && (temMarcadorResidual || densidadeCaracteres > 0.05)) {
      console.warn('[BRAVE] Texto rejeitado: ainda contém markup residual');
      return null;
    }
    if (texto) {
      const rotulo = origem ? ` (origem=${origem})` : '';
      console.log(`[BRAVE] OK!${rotulo} ${texto.length} chars obtidos.`);
      return texto;
    }
    return null;
  } catch (err) {
    console.error('[BRAVE] Erro:', err);
    return null;
  }
}

async function buscarCitacoesFilme(nomeFilme) {
  try {
    const query = `"${nomeFilme}" movie quotes memorable lines`;
    const resultado = await buscarBrave(query);
    if (resultado) {
      const frases = [];
      for (const linha of resultado.split('\n')) {
        const citacoes = linha.match(/["""\u201C\u201D]([^""\u201C\u201D]{10,80})["""\u201C\u201D]/g);
        if (citacoes) {
          for (const c of citacoes) {
            const limpa = c.replace(/["""\u201C\u201D]/g, '').trim();
            if (limpa.length > 15 && !frases.includes(limpa)) {
              frases.push(limpa);
            }
            if (frases.length >= 3) break;
          }
        }
        if (frases.length >= 3) break;
      }
      if (frases.length >= 3) return frases.slice(0, 3);
    }
  } catch (err) {
    console.error('[CITACOES] Erro:', err);
  }
  return [];
}

async function buscarLetraPorIdLrclib(id) {
  if (!id) return null;
  console.log('[LETRA] CAMADA 0: LRCLIB /api/get/{id}...');
  try {
    await lrclibThrottle();
    const resp = await fetch(`${LRCLIB_URL}/get/${encodeURIComponent(id)}`, { headers: lrclibHeaders() });
    if (resp.status === 429) {
      const retryAfter = parseInt(resp.headers.get('Retry-After') || '2', 10);
      console.log(`[LETRA] LRCLIB /api/get/{id} rate limited. Aguardando ${retryAfter}s...`);
      await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
      // No retry, tenta de novo
      const retryResp = await fetch(`${LRCLIB_URL}/get/${encodeURIComponent(id)}`, { headers: lrclibHeaders() });
      if (retryResp.ok) {
        const data = await retryResp.json();
        if (data?.plainLyrics) {
          console.log('[LETRA] LRCLIB /api/get/{id}: Letra encontrada (apos retry)!');
          return {lyrics:data.plainLyrics.substring(0,5000),instrumental:false};
        }
        if(data?.instrumental===true){
          return {lyrics:null,instrumental:true};
        }
      }
    } else if (resp.ok) {
      const data = await resp.json();
      if (data?.plainLyrics) {
        console.log('[LETRA] LRCLIB /api/get/{id}: Letra encontrada!');
        return {lyrics:data.plainLyrics.substring(0,5000),instrumental:false};
      }
      if(data?.instrumental===true){
        return {lyrics:null,instrumental:true};
      }
    }
  } catch (err) {
    console.error('[LETRA] LRCLIB /api/get/{id} erro:', err);
  }
  return null;
}

async function buscarLetraMusica(nomeMusica, artista, env, lrclibId = null, requestId = null) {
  const nomeLimpo = limparTermoMusica(nomeMusica);
  const artistaLimpo = limparTermoMusica(artista) || artista;
  let providerUnavailable=false;
  let providerResponded=false;

  // CAMADA 0: busca direta por ID do LRCLIB (só quando o usuário escolheu
  // uma sugestão do autocomplete — é uma busca exata, sem ambiguidade).
  if (lrclibId) {
    const letraPorId = await buscarLetraPorIdLrclib(lrclibId);
    if (letraPorId?.lyrics) return {lyrics:letraPorId.lyrics,source:'lrclib',lyrics_status:'FOUND'};
    if (letraPorId?.instrumental) return {lyrics:null,source:'lrclib',lyrics_status:'INSTRUMENTAL_CONFIRMED',evidence_source:'lrclib'};
    console.log('[LETRA] CAMADA 0 falhou, seguindo para as demais camadas...');
  }

  console.log('[LETRA] CAMADA 1: LRCLIB /api/get...');
  try {
    await lrclibThrottle();
    const params = new URLSearchParams({ track_name: nomeLimpo, artist_name: artistaLimpo });
    const resp = await fetch(`${LRCLIB_GET_URL}?${params}`, { headers: lrclibHeaders() });
    providerResponded=resp.status!==429&&resp.status<500;
    if (resp.status === 429) {
      providerUnavailable=true;
      const retryAfter = parseInt(resp.headers.get('Retry-After') || '2', 10);
      console.log(`[LETRA] LRCLIB rate limited. Aguardando ${retryAfter}s...`);
      await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
      const retryResp = await fetch(`${LRCLIB_GET_URL}?${params}`, { headers: lrclibHeaders() });
      if (retryResp.ok) {
        const data = await retryResp.json();
        if (selectLyricsMatch({title:nomeLimpo,artist:artistaLimpo},[data])?.plainLyrics) {
          console.log('[LETRA] LRCLIB /api/get: Letra encontrada (apos retry)!');
          return {lyrics:data.plainLyrics.substring(0, 5000),source:'lrclib',lyrics_status:'FOUND'};
        }
        const matched=selectLyricsMatch({title:nomeLimpo,artist:artistaLimpo},[data]);
        if(matched?.instrumental)return {lyrics:null,source:'lrclib',lyrics_status:'INSTRUMENTAL_CONFIRMED',evidence_source:'lrclib'};
      }
    } else if (resp.ok) {
      const data = await resp.json();
      if (selectLyricsMatch({title:nomeLimpo,artist:artistaLimpo},[data])?.plainLyrics) {
        console.log('[LETRA] LRCLIB /api/get: Letra encontrada!');
        return {lyrics:data.plainLyrics.substring(0, 5000),source:'lrclib',lyrics_status:'FOUND'};
      }
      const matched=selectLyricsMatch({title:nomeLimpo,artist:artistaLimpo},[data]);
      if(matched?.instrumental)return {lyrics:null,source:'lrclib',lyrics_status:'INSTRUMENTAL_CONFIRMED',evidence_source:'lrclib'};
      }
  } catch (err) {
    providerUnavailable=true;
    console.error('[LETRA] LRCLIB /api/get erro:', err);
  }

  console.log('[LETRA] CAMADA 1b: LRCLIB /api/search (fallback)...');
  try {
    await lrclibThrottle();
    const paramsSearch = new URLSearchParams({ track_name: nomeLimpo, artist_name: artistaLimpo });
    const respSearch = await fetch(`${LRCLIB_SEARCH_URL}?${paramsSearch}`, { headers: lrclibHeaders() });
    providerResponded=providerResponded||(respSearch.status!==429&&respSearch.status<500);
    if (respSearch.status === 429) {
      providerUnavailable=true;
      const retryAfter = parseInt(respSearch.headers.get('Retry-After') || '2', 10);
      console.log(`[LETRA] LRCLIB search rate limited. Aguardando ${retryAfter}s...`);
      await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
      const retryResp = await fetch(`${LRCLIB_SEARCH_URL}?${paramsSearch}`, { headers: lrclibHeaders() });
      if (retryResp.ok) {
        const dados = await retryResp.json();
        // Percorre o array e usa o PRIMEIRO item que tenha plainLyrics não vazio
        // (o índice 0 pode ser um instrumental/cover/só syncedLyrics).
        const comLetra = selectLyricsMatch({title:nomeLimpo,artist:artistaLimpo},dados);
        if (comLetra) {
          console.log('[LETRA] LRCLIB /api/search: Letra encontrada (apos retry)!');
          console.log(JSON.stringify({event:'lyrics_match_resolved',provider:'lrclib',provider_id:String(comLetra.provider_id||comLetra.id||''),title:comLetra.title||comLetra.trackName,artist:comLetra.artist||comLetra.artistName,stage:'lyrics'}));
          if(comLetra.instrumental)return {lyrics:null,source:'lrclib',lrclib_id:comLetra.provider_id||comLetra.id,lyrics_status:'INSTRUMENTAL_CONFIRMED',evidence_source:'lrclib'};
          return {lyrics:comLetra.plainLyrics.substring(0, 5000),source:'lrclib',lrclib_id:comLetra.provider_id||comLetra.id,lyrics_status:'FOUND'};
        }
      }
    } else if (respSearch.ok) {
      const dados = await respSearch.json();
      const comLetra = selectLyricsMatch({title:nomeLimpo,artist:artistaLimpo},dados);
      if (comLetra) {
        console.log('[LETRA] LRCLIB /api/search: Letra encontrada!');
        console.log(JSON.stringify({event:'lyrics_match_resolved',provider:'lrclib',provider_id:String(comLetra.provider_id||comLetra.id||''),title:comLetra.title||comLetra.trackName,artist:comLetra.artist||comLetra.artistName,stage:'lyrics'}));
        if(comLetra.instrumental)return {lyrics:null,source:'lrclib',lrclib_id:comLetra.provider_id||comLetra.id,lyrics_status:'INSTRUMENTAL_CONFIRMED',evidence_source:'lrclib'};
        return {lyrics:comLetra.plainLyrics.substring(0, 5000),source:'lrclib',lrclib_id:comLetra.provider_id||comLetra.id,lyrics_status:'FOUND'};
      }
    }
  } catch (err) {
    providerUnavailable=true;
    console.error('[LETRA] LRCLIB /api/search erro:', err);
  }
  console.log(JSON.stringify({event:'lyrics_match_rejected',request_id:requestId,provider:'lrclib',title:nomeLimpo,artist:artistaLimpo,stage:'lyrics'}));

  console.log('[LETRA] CAMADA 2: Genius...');
  const geniusKey = env?.GENIUS_API_KEY;
  if (geniusKey) {
    try {
      const query = encodeURIComponent(`${nomeLimpo} ${artistaLimpo}`);
      const resp = await fetch(`https://api.genius.com/search?q=${query}`, {
        headers: { Authorization: `Bearer ${geniusKey}`, 'User-Agent': MOOVIBE_USER_AGENT },
      });
      providerResponded=providerResponded||(resp.status!==429&&resp.status<500);
      if (!resp.ok) {
        if(resp.status===429||resp.status>=500)providerUnavailable=true;
        const errorText = await resp.text().catch(() => 'Unknown error');
        console.error(`[GENIUS] Falhou com status ${resp.status}:`, errorText.substring(0, 300));
        return null;
      }
      const dados = await resp.json();
      const hit = selectGeniusHit({title:nomeLimpo,artist:artistaLimpo},dados?.response?.hits);
      if (hit?.url) {
        const pageResp = await fetch(hit.url, { headers: { 'User-Agent': MOOVIBE_USER_AGENT } });
        if (!pageResp.ok) {
          const errorText = await pageResp.text().catch(() => 'Unknown error');
          console.error(`[GENIUS] Página falhou com status ${pageResp.status}:`, errorText.substring(0, 300));
          return null;
        }
        const html = await pageResp.text();
        // ATENÇÃO: o Genius mudou a marcação de letra várias vezes. Hoje ele usa
        // data-lyrics-container="true" (a antiga <div class="lyrics"> não existe mais).
        // Este seletor pode precisar de manutenção futura se o Genius mudar o HTML de novo.
        const containersLyrics = html.match(/<div[^>]*data-lyrics-container="true"[^>]*>[\s\S]*?<\/div>/gi) || [];
        if (containersLyrics.length > 0) {
          const letraGeniusConcatenada = containersLyrics.join(' ');
          console.log(`[LETRA] Genius: Letra encontrada (${containersLyrics.length} container(s))!`);
          return {lyrics:limparHTML(letraGeniusConcatenada).substring(0, 5000),source:'genius',lyrics_status:'FOUND'};
        }
        // Fallback: se o seletor novo não casar, tenta o antigo antes de desistir
        const lyricsMatch = html.match(/<div[^>]*class="lyrics"[^>]*>([\s\S]*?)<\/div>/i);
        if (lyricsMatch) {
          console.log('[LETRA] Genius: Letra encontrada (seletor legado class="lyrics")!');
          return {lyrics:limparHTML(lyricsMatch[1]).substring(0, 5000),source:'genius',lyrics_status:'FOUND'};
        }
      }
      if(!hit)console.log(JSON.stringify({event:'lyrics_match_rejected',request_id:requestId,provider:'genius',title:nomeLimpo,artist:artistaLimpo,candidate_count:dados?.response?.hits?.length||0,stage:'lyrics'}));
    } catch (err) {
      providerUnavailable=true;
      console.error('[LETRA] Genius erro:', err);
    }
  }

  console.log('[LETRA] Todas as camadas falharam.');
  return {lyrics:null,source:null,lyrics_status:providerUnavailable&&!providerResponded?'PROVIDER_UNAVAILABLE':'NOT_FOUND'};
}

function extrairTextoGeniusDOM(no) {
  if (no === null || no === undefined) return '';
  if (typeof no === 'string') return no;
  if (Array.isArray(no)) return no.map(extrairTextoGeniusDOM).join('');
  if (typeof no === 'object') {
    if (no.children) return no.children.map(extrairTextoGeniusDOM).join('');
    if (no.text) return String(no.text);
    return '';
  }
  return '';
}

async function buscarDuckDuckGo(query) {
  try {
    const url = `${DUCKDUCKGO_URL}?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
    const resp = await fetch(url, { headers: { 'User-Agent': MOOVIBE_USER_AGENT } });
    if (!resp.ok) {
      const errorText = await resp.text().catch(() => 'Unknown error');
      console.error(`[DUCKDUCKGO] Falhou com status ${resp.status}:`, errorText.substring(0, 300));
      return null;
    }
    const dados = await resp.json();
    let texto = dados?.AbstractText || '';
    if (!texto) texto = dados?.Answer || '';
    if (!texto) {
      console.log('[DUCKDUCKGO] Sem resultado (AbstractText e Answer vazios).');
      return null;
    }
    texto = texto.replace(/\s+/g, ' ').trim();
    console.log(`[DUCKDUCKGO] OK! ${texto.length} chars obtidos.`);
    return texto.substring(0, 2000);
  } catch (err) {
    console.error('[DUCKDUCKGO] Erro:', err);
    return null;
  }
}

async function buscarContextoMusica(nomeMusica, artista, env, letra, lang = 'en') {
  const nomeLimpo = limparTermoMusica(nomeMusica);
  const artistaLimpo = limparTermoMusica(artista) || artista;
  const termoBusca = `${nomeLimpo} ${artistaLimpo}`;

  console.log('[CONTEXTO] CAMADA 1: Genius (descricao via /songs/{id})...');
  if (env.GENIUS_API_KEY) {
    try {
      const query = encodeURIComponent(`${nomeLimpo} ${artistaLimpo}`);
      const resp = await fetch(`${GENIUS_SEARCH_URL}?q=${query}`, {
        headers: { Authorization: `Bearer ${env.GENIUS_API_KEY}`, 'User-Agent': MOOVIBE_USER_AGENT },
      });
      if (!resp.ok) {
        const errorText = await resp.text().catch(() => 'Unknown error');
        console.error(`[GENIUS] Falhou com status ${resp.status}:`, errorText.substring(0, 300));
      } else {
        const dados = await resp.json();
        const hit = selectGeniusHit({title:nomeLimpo,artist:artistaLimpo},dados?.response?.hits);
        if (hit?.id) {
          console.log(`[CONTEXTO] Genius: song id = ${hit.id}`);
          const songResp = await fetch(`${GENIUS_SONGS_URL}/${hit.id}`, {
            headers: { Authorization: `Bearer ${env.GENIUS_API_KEY}`, 'User-Agent': MOOVIBE_USER_AGENT },
          });
          if (!songResp.ok) {
            const errorText = await songResp.text().catch(() => 'Unknown error');
            console.error(`[GENIUS] /songs falhou com status ${songResp.status}:`, errorText.substring(0, 300));
          } else {
            const songData = await songResp.json();
            const descDom = songData?.response?.song?.description?.dom;
            if (descDom) {
              const textoDesc = extrairTextoGeniusDOM(descDom).replace(/\s+/g, ' ').trim();
              if (textoDesc && textoDesc.length >= 30 && textoDesc.trim() !== '?') {
                console.log('[CONTEXTO] FONTE=GENIUS');
                console.log('[CONTEXTO] Genius: Descricao oficial encontrada!');
                return textoDesc.substring(0, 2000);
              } else {
                console.log('[CONTEXTO] Genius: descricao vazia/placeholder, seguindo para próxima camada.');
              }
            } else {
              console.log('[CONTEXTO] Genius: description.dom vazio/ausente, seguindo para próxima camada.');
            }
          }
        }
      }
    } catch (err) {
      console.error('[CONTEXTO] Genius erro:', err);
    }
  }

  console.log('[CONTEXTO] CAMADA 2: DuckDuckGo Instant Answer...');
  const ctxDdg = await buscarDuckDuckGo(`${nomeLimpo} ${artistaLimpo} song meaning`);
  if (ctxDdg) {
    console.log('[CONTEXTO] FONTE=DUCKDUCKGO');
    console.log('[CONTEXTO] DuckDuckGo: Contexto encontrado!');
    return ctxDdg.substring(0, 2000);
  }

  console.log('[CONTEXTO] CAMADA 3: Wikipedia...');
  const wikiApiCtx = lang === 'pt-BR' ? WIKIPEDIA_PT_API : WIKIPEDIA_EN_API;
  try {
    const url = `${wikiApiCtx}${encodeURIComponent(termoBusca)}`;
    const resp = await fetch(url, { headers: { 'User-Agent': MOOVIBE_USER_AGENT } });
    if (!resp.ok) {
      const errorText = await resp.text().catch(() => 'Unknown error');
      console.error(`[WIKIPEDIA] Falhou com status ${resp.status}:`, errorText.substring(0, 300));
    } else {
      const dados = await resp.json();
      if (dados.type !== 'disambiguation' && dados.extract) {
        console.log('[CONTEXTO] FONTE=WIKIPEDIA');
        console.log('[CONTEXTO] Wikipedia: Contexto encontrado!');
        return dados.extract.substring(0, 2000);
      }
    }
  } catch (err) {
    console.error('[CONTEXTO] Wikipedia erro:', err);
  }

  console.log('[CONTEXTO] CAMADA 4: Brave Search...');
  const ctxBrave = await buscarBrave(`significado da musica ${nomeLimpo} ${artistaLimpo}`, 'CONTEXTO');
  if (ctxBrave && validarContexto(ctxBrave, letra)) {
    console.log('[CONTEXTO] FONTE=BRAVE');
    console.log('[CONTEXTO] Brave Search: Contexto encontrado!');
    return ctxBrave.substring(0, 2000);
  }

  console.log('[CONTEXTO] CAMADA 5: OpenRouter (mini-IA)...');
  if (env.OPENROUTER_API_KEY) {
    try {
      const idiomaPrompt = `in ${getLanguageConfig(lang).aiName}`;
      const prompt = `Pesquise na web a história real, inspiração e o significado da música '${nomeLimpo}' de '${artistaLimpo}'. Retorne apenas um parágrafo curto ${idiomaPrompt} explicando o contexto.`;
      const payload = {
        model: OPENROUTER_MODEL,
        temperature: 0.3,
        max_tokens: 300,
        messages: [{ role: 'user', content: prompt }],
      };
      console.log('\n[DEBUG] Enviando Payload para OpenRouter (CONTEXTO):', JSON.stringify(payload, null, 2));
      console.log(`[CONTEXTO] Tentando modelo: ${OPENROUTER_MODEL}...`);
      const resp = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://moovibe.pages.dev',
          'X-Title': 'Moovibe',
        },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) {
        const errorText = await resp.text().catch(() => 'Unknown error');
        console.error(`[OPENROUTER CONTEXTO] Falhou com status ${resp.status}:`, errorText.substring(0, 300));
      } else {
        const dados = await resp.json();
        const aiContent = dados?.choices?.[0]?.message?.content;
        if (!aiContent) {
          console.error('[OPENROUTER CONTEXTO] OpenRouter não retornou escolhas válidas.');
        } else {
          const texto = aiContent.trim();
          console.log(`[CONTEXTO] Resposta Bruta: ${texto.substring(0, 300)}...`);
          if (texto && validarContexto(texto, letra)) {
            console.log('[CONTEXTO] FONTE=IA');
            console.log('[CONTEXTO] OpenRouter: Contexto gerado via IA!');
            return texto.substring(0, 2000);
          }
        }
      }
    } catch (err) {
      console.error('[CONTEXTO] OpenRouter erro:', err);
    }
  }

  console.log('[CONTEXTO] Todas as camadas falharam.');
  return null;
}

/**
 * Busca capa e preview de áudio com fallback sequencial.
 *
 * Pipeline:
 *   1. Apple/iTunes (capa + preview)
 *   2. Deezer (capa + preview) - se Apple falhar
 *   3. MusicBrainz + Cover Art Archive (apenas capa) - se anteriores falharem
 *
 * Capa e preview são independentes: se a Apple retornar capa mas não preview,
 * tenta-se o preview do Deezer sem descartar a capa da Apple.
 */
export async function buscarCapaMusica(nomeMusica, artista, canonical = {}) {
  const wanted={title:canonical.trackName||nomeMusica,artist:canonical.artistName||artista,album:canonical.albumName||'',duration:canonical.duration||null};
  let coverUrl = canonical.provider==='spotify'&&canonical.album_image_url?canonical.album_image_url:null;
  let previewUrl = null;
  let coverSource = coverUrl?'spotify':null;
  let previewSource = null;

  // --- Tenta Apple/iTunes ---
  try {
    const query = encodeURIComponent(`${nomeMusica} ${artista}`);
    const url = `https://itunes.apple.com/search?term=${query}&entity=song&limit=20`;
    const resp = await fetch(url, {
      headers: { 'User-Agent': MOOVIBE_USER_AGENT },
    });
    if (resp.ok) {
      const dados = await resp.json();
      const track = selectBestTrack(wanted,(dados?.results||[]).map(item=>({...item,title:item.trackName,artist:item.artistName,album:item.collectionName,duration:item.trackTimeMillis?item.trackTimeMillis/1000:null})));
      if (!coverUrl&&track?.artworkUrl100) {
        coverUrl = track.artworkUrl100.replace('100x100bb', '1000x1000bb');
        coverSource = 'apple';
      }
      if (track?.previewUrl) {
        previewUrl = track.previewUrl;
        previewSource = 'apple';
      }
    }
  } catch (err) {
    console.error('[APPLE MUSIC] Erro:', err);
  }

  // Se Apple não retornou capa, tenta Deezer
  if (!coverUrl) {
    try {
      const query = encodeURIComponent(`${artista} ${nomeMusica}`);
      const deezerResp = await fetch(`https://api.deezer.com/search?q=${query}&limit=20`, {
        headers: { 'User-Agent': MOOVIBE_USER_AGENT },
      });
      if (deezerResp.ok) {
        const deezerData = await deezerResp.json();
        const deezerTrack = selectBestTrack(wanted,(deezerData?.data||[]).map(item=>({...item,title:item.title,artist:item.artist?.name,album:item.album?.title,duration:item.duration})));
        if (deezerTrack) {
          if (deezerTrack.album?.cover_big) {
            coverUrl = deezerTrack.album.cover_big;
            coverSource = 'deezer';
          }
          if (!previewUrl && deezerTrack.preview) {
            previewUrl = deezerTrack.preview;
            previewSource = 'deezer';
          }
        }
      }
    } catch (err) {
      console.error('[DEEZER] Erro:', err);
    }
  }

  // Se Apple não retornou preview, tenta Deezer para preview
  if (!previewUrl) {
    try {
      const query = encodeURIComponent(`${artista} ${nomeMusica}`);
      const deezerResp = await fetch(`https://api.deezer.com/search?q=${query}&limit=20`, {
        headers: { 'User-Agent': MOOVIBE_USER_AGENT },
      });
      if (deezerResp.ok) {
        const deezerData = await deezerResp.json();
        const deezerTrack = selectBestTrack(wanted,(deezerData?.data||[]).map(item=>({...item,title:item.title,artist:item.artist?.name,album:item.album?.title,duration:item.duration})));
        if (deezerTrack?.preview) {
          previewUrl = deezerTrack.preview;
          previewSource = 'deezer';
        }
      }
    } catch (err) {
      console.error('[DEEZER] Erro no preview:', err);
    }
  }

  // Se ainda não tem capa, tenta MusicBrainz + Cover Art Archive
  if (!coverUrl) {
    try {
      const query = encodeURIComponent(`${artista} ${nomeMusica}`);
      const mbResp = await fetch(
        `https://musicbrainz.org/ws/2/recording/?query=${query}&fmt=json&limit=20`,
        {
          headers: {
            'User-Agent': `${MOOVIBE_USER_AGENT}`,
          },
        }
      );
      if (mbResp.ok) {
        const mbData = await mbResp.json();
        const recording=selectBestTrack(wanted,(mbData?.recordings||[]).map(item=>({...item,title:item.title,artist:item['artist-credit']?.map(x=>x.name).join(' '),album:item.releases?.[0]?.title,duration:item.length?item.length/1000:null})));
        const releaseId = recording?.releases?.[0]?.id;
        if (releaseId) {
          const caaResp = await fetch(
            `https://coverartarchive.org/release/${releaseId}`,
            {
              headers: {
                'User-Agent': `${MOOVIBE_USER_AGENT}`,
              },
            }
          );
          if (caaResp.ok) {
            const caaData = await caaResp.json();
            const front = caaData.images?.find(
              (img) => img.front === true || img.type === 'Front'
            );
            if (front?.image) {
              coverUrl = front.image;
              coverSource = 'musicbrainz';
            } else if (caaData.images?.[0]?.image) {
              coverUrl = caaData.images[0].image;
              coverSource = 'musicbrainz';
            }
          }
        }
      }
    } catch (err) {
      console.error('[MUSICBRAINZ] Erro:', err);
    }
  }

  return {
    coverUrl,
    previewUrl,
    coverSource,
    previewSource,
  };
}

function musicContextKey(song){return `music-context:${song.provider}:${song.provider_id}`;}
async function obterCacheMusica(song, env) {
  try {
    const kv = env.MOOVIBE_DB;
    if (!kv) return null;
    const key = musicContextKey(song);
    const cached = await kv.get(key, 'json');
    if (cached) {
      console.log(`[CACHE] Cache encontrado para chave: ${key}`);
      return cached;
    }
    return null;
  } catch (err) {
    console.error('[CACHE] Falha ao ler cache:', err);
    return null;
  }
}

async function gravarCacheMusica(song, letra, contextoExtra, env) {
  try {
    const kv = env.MOOVIBE_DB;
    if (!kv) return;
    const key = musicContextKey(song);
    const payload = { letra, contexto: contextoExtra };
    await kv.put(key, JSON.stringify(payload), { expirationTtl: 60 * 60 * 24 * 30 });
    console.log(`[CACHE] Cache gravado para chave: ${key}`);
  } catch (err) {
    console.error('[CACHE] Falha ao gravar cache:', err);
  }
}

async function obterRecomendacaoIA(nomeMusica, artista, letra, contextoExtra, apiKey, filmesExcluidosGlobais = [], filmesExcluidosMusica = [], lang = 'en', musicasExtras = []) {
  if (!apiKey) return null;

  let regraGlobal = '';
  if (Array.isArray(filmesExcluidosGlobais) && filmesExcluidosGlobais.length > 0) {
    regraGlobal = `REGRA DE DIVERSIFICAÇÃO GLOBAL: NÃO recomende nenhum destes filmes sob nenhuma hipótese: ${filmesExcluidosGlobais.join(', ')}.\n\n`;
  }
  let regraEspecifica = '';
  if (Array.isArray(filmesExcluidosMusica) && filmesExcluidosMusica.length > 0) {
    regraEspecifica = `REGRA ESPECÍFICA DA MÚSICA: Para esta música específica, os seguintes filmes já foram recomendados recentemente e estão PROIBIDOS de serem repetidos: ${filmesExcluidosMusica.join(', ')}. Escolha algo novo.\n\n`;
  }

  const idiomaJustificativa = `in ${getLanguageConfig(lang).aiName}, up to 4 sentences`;
  const promptSistema = `Voce e um curador de cinema genial. O usuario vai te passar de 1 a 3 musicas e voce deve sugerir EXATAMENTE UM filme que compartilhe exatamente da mesma atmosfera emocional, paleta de cores subtendida, ritmo psicologico ou alma lirica dessas musicas. Nao se limite a conexoes obvias. Pense na vibe.\n\n${regraGlobal}${regraEspecifica}REGRA DE PROFUNDIDADE: Quanto mais musicas forem fornecidas, mais detalhada e profunda deve ser a justificativa/analise do filme principal. Com 1 musica, escreva normalmente. Com 2 musicas, escreva uma analise mais rica. Com 3 musicas, escreva uma analise extensa e detalhada conectando todas as vibes.\n\nCRITICO: Voce DEVE sugerir um filme REAL existente no banco de dados do TMDb. PROIBIDO inventar titulos de filmes. Use APENAS o titulo original ou oficial em ingles/portugues. NAO use caracteres asiaticos (como chines, japones, coreano) a menos que seja um filme autenticamente asiatico com titulo original nesses caracteres. Se nao tiver certeza, escolha um filme classico e bem conhecido.\n\nREGRA ABSOLUTA: No campo 'filme', retorne APENAS o nome comercial puro do filme (em ingles ou portugues). E terminantemente PROIBIDO embutir o ano ao lado do nome do filme nesse campo. Por exemplo, retorne 'The Great Gatsby' e NUNCA 'The Great Gatsby 2013'. O ano de lancamento deve habitar estritamente e apenas o campo 'ano' do JSON.\n\nTAREFA EXTRA: Usando a letra da musica fornecida, extraia 3 trechos curtos (cada um entre 15 e 80 caracteres) que melhor capturem a vibe e a conexao emocional com o filme sugerido. Retorne esses trechos no campo 'citacoes' como um array de 3 strings.\n\nSUGESTOES ALTERNATIVAS: Alem do filme principal, sugira EXATAMENTE 2 filmes alternativos que tambem combinem com a vibe das musicas, mas que sejam diferentes do filme principal. Cada alternativa deve ter: 'chamada' (uma frase curta e convidativa, ex: "Se voce quer algo mais divertido"), 'titulo' (nome do filme SEM ano), 'ano' (4 digitos), 'diretor' (nome do diretor). Nao inclua sinopses longas.\n\nSua resposta DEVE ser estritamente um formato JSON valido (sem qualquer tipo de formatacao markdown, apenas as chaves brutas). O JSON deve conter as seguintes chaves exatas:\n{\n  "filme": "Nome exato do filme (de preferencia o titulo original em ingles ou o mais conhecido, SEM o ano)",\n  "ano": "Ano de lancamento do filme sugerido (Apenas os 4 digitos numericos, ex: 2002)",\n  "justificativa": "Uma explicacao poetica, profunda e envolvente (${idiomaJustificativa}) conectando sentimentos da musica/letra com o filme.",\n  "citacoes": ["Trecho 1 da letra que conecta com o filme", "Trecho 2 da letra que conecta com o filme", "Trecho 3 da letra que conecta com o filme"],\n  "vibe_title": "Um titulo CURTO e impactante em MAIUSCULAS (2-3 palavras) que capture a vibe, ex: 'OPERATIC CHAOS' ou 'MELANCHOLIC DREAM'",\n  "tags": ["Array de 4 tags em MAIUSCULAS descrevendo a vibe, ex: GRANDIOSE, TRAGICOMIC, CATHARTIC, MOSAIC"],\n  "alternativas": [\n    {"chamada": "Frase curta convidativa", "titulo": "Nome do filme alternativo SEM ano", "ano": "2020", "diretor": "Nome do diretor"},\n    {"chamada": "Frase curta convidativa", "titulo": "Nome do filme alternativo SEM ano", "ano": "2018", "diretor": "Nome do diretor"}\n  ]\n}`;

  let conteudoUsuario = `Musica principal: '${nomeMusica}' do artista '${artista}'.\n`;
  if (Array.isArray(musicasExtras) && musicasExtras.length > 0) {
    conteudoUsuario += `Musicas adicionais fornecidas pelo usuario (use todas para capturar a vibe completa):\n`;
    musicasExtras.forEach((m, i) => {
      conteudoUsuario += `  ${i + 2}. ${m}\n`;
    });
    conteudoUsuario += `\n`;
  }
  if (letra) {
    conteudoUsuario += `Use a letra da musica para capturar a essencia poetica profunda:\n${letra}\n\n`;
  } else {
    conteudoUsuario += "(Nao encontramos a letra no banco de dados, baseie-se no tema geral da musica).\nComo nao temos a letra, gere 3 citacoes genericas sobre cinema ou inspiracao que combinem com o filme.\n\n";
  }
  if (contextoExtra) {
    conteudoUsuario += `Contexto historico, significado e fatos adicionais sobre a musica para te ajudar na escolha:\n${contextoExtra}\n`;
  }

  try {
    const body = {
      model: OPENROUTER_MODEL,
      temperature: 0.3,
      reasoning: { effort: 'low', exclude: true },
      messages: [
        { role: 'system', content: promptSistema },
        { role: 'user', content: conteudoUsuario },
      ],
    };
    console.log('\n[DEBUG] Enviando Payload para OpenRouter (RECOMENDACAO):', JSON.stringify(body, null, 2));
    console.log(`[OPENROUTER] Tentando modelo: ${OPENROUTER_MODEL}`);
    let resp = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://moovibe.pages.dev',
        'X-Title': 'Moovibe',
      },
      body: JSON.stringify(body),
    });
    // Fallback: alguns modelos exigem reasoning obrigatório e rejeitam o
    // parâmetro `reasoning` com erro 400. Se isso acontecer, refaz a chamada
    // uma vez sem o campo `reasoning`.
    if (resp.status === 400) {
      const errorText = await resp.text().catch(() => '');
      if (errorText.toLowerCase().includes('reasoning')) {
        console.log('[OPENROUTER] Modelo rejeitou parametro reasoning, tentando sem ele...');
        const { reasoning, ...bodySemReasoning } = body;
        console.log('[DEBUG] Payload sem reasoning:', JSON.stringify(bodySemReasoning, null, 2));
        resp = await fetch(OPENROUTER_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://moovibe.pages.dev',
            'X-Title': 'Moovibe',
          },
          body: JSON.stringify(bodySemReasoning),
        });
      }
    }
    if (!resp.ok) {
      const errorText = await resp.text().catch(() => 'Unknown error');
      console.error(`[OPENROUTER RECOMENDACAO] Falhou com status ${resp.status}:`, errorText.substring(0, 300));
      if (resp.status === 429) {
        return { _errorCode: 'RATE_LIMITED' };
      }
      return { _errorCode: 'AI_UNAVAILABLE' };
    }
    const dados = await resp.json();
    const aiContent = dados?.choices?.[0]?.message?.content;
    if (!aiContent) {
      console.error('[OPENROUTER RECOMENDACAO] OpenRouter não retornou escolhas válidas. Payload:', JSON.stringify(dados).substring(0, 500));
      return { _errorCode: 'AI_UNAVAILABLE' };
    }
    let textoIA = aiContent.trim();
    console.log(`[OPENROUTER] Resposta Bruta:\n${textoIA}\n`);
    if (!textoIA) return null;
    textoIA = textoIA.replace(/```json/g, '').replace(/```/g, '').trim();

    // Apenas considera "User Safety" se for a frase exata (sem a palavra solta "safe")
    const isSafety = /User Safety/i.test(textoIA);
    if (!isSafety) {
      const parsed = extrairJSON(textoIA);
      if (parsed && typeof parsed === 'object' && parsed.filme) {
        parsed.filme = sanitizarTituloFilme(parsed.filme || parsed.filme_sugerido || '');
        if (!parsed.citacoes || !Array.isArray(parsed.citacoes) || parsed.citacoes.length < 3) {
          const quotes = extrairQuotesDaLetra(letra, 3);
          parsed.citacoes = quotes.length >= 3 ? quotes : [];
        }
        return parsed;
      }
    }

    // Se não extraiu JSON E o texto contém "User Safety", faz retry
    if (isSafety) {
      for (let tentativa = 1; tentativa <= 2; tentativa++) {
        console.log(`[OPENROUTER] Resposta de seguranca detectada, tentando novamente (tentativa ${tentativa}/3)...`);
        await new Promise(r => setTimeout(r, 1500 * tentativa));
        try {
          const respRetry = await fetch(OPENROUTER_URL, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': 'https://moovibe.pages.dev',
              'X-Title': 'Moovibe',
            },
            body: JSON.stringify(body),
          });
          if (!respRetry.ok) continue;
          const dadosRetry = await respRetry.json();
          const textoRetry = (dadosRetry?.choices?.[0]?.message?.content || '').trim();
          if (!textoRetry) continue;
          const textoRetryLimpo = textoRetry.replace(/```json/g, '').replace(/```/g, '').trim();
          const parsedRetry = extrairJSON(textoRetryLimpo);
          if (parsedRetry && typeof parsedRetry === 'object' && parsedRetry.filme) {
            console.log('=== [DEBUG] JSON EXTRAIDO COM SUCESSO (RETRY) ===');
            console.log(JSON.stringify(parsedRetry, null, 2));
            parsedRetry.filme = sanitizarTituloFilme(parsedRetry.filme || parsedRetry.filme_sugerido || '');
            if (!parsedRetry.citacoes || !Array.isArray(parsedRetry.citacoes) || parsedRetry.citacoes.length < 3) {
              const quotes = extrairQuotesDaLetra(letra, 3);
              parsedRetry.citacoes = quotes.length >= 3 ? quotes : [];
            }
            return parsedRetry;
          }
        } catch (err) {
          console.error('[OPENROUTER] Erro no retry:', err);
          continue;
        }
      }
    }

    console.error('[OPENROUTER] Nenhum JSON encontrado na resposta.');
    return { _errorCode: 'AI_UNAVAILABLE' };
  } catch (err) {
    console.error('[OPENROUTER] Erro na requisicao:', err);
    return { _errorCode: 'AI_UNAVAILABLE' };
  }
}

/**
 * Seleciona a melhor imagem de um array de imagens do TMDb.
 * Prioriza:
 *   1. Idioma preferido (ex: 'en' ou 'pt')
 *   2. Maior vote_average (com fallback para 0)
 *   3. Maior vote_count (com fallback para 0)
 *   4. Maior resolução (width * height)
 */
function selecionarMelhorImagem(imagens, idiomaPreferido = 'en') {
  if (!imagens || imagens.length === 0) return null;

  const pontuacao = (img) => {
    let pontos = 0;
    const idioma = (img.iso_639_1 || '').toLowerCase();
    // Prioriza idioma preferido, depois sem idioma, depois outros
    if (idioma === idiomaPreferido) pontos += 100;
    else if (idioma === '') pontos += 50;
    // Maior vote_average
    pontos += Math.min((img.vote_average || 0) * 10, 40);
    // Maior vote_count (normalizado)
    pontos += Math.min((img.vote_count || 0) / 10, 30);
    // Maior resolução
    const resolucao = (img.width || 0) * (img.height || 0);
    if (resolucao > 0) {
      pontos += Math.min(resolucao / 100000, 20);
    }
    return pontos;
  };

  return imagens.reduce((melhor, atual) => {
    return pontuacao(atual) > pontuacao(melhor) ? atual : melhor;
  }, imagens[0]);
}

async function obterDetalhesTMDB(nomeFilme, apiKey, ano, lang = 'en') {
  if (!apiKey) return null;
  try {
    const tmdbLang = lang === 'pt-BR' ? 'pt-BR' : 'en-US';
    const paramsBusca = new URLSearchParams({ api_key: apiKey, query: nomeFilme, language: tmdbLang });
    if (ano) paramsBusca.set('primary_release_year', ano);
    const respBusca = await fetch(`${TMDB_BUSCA_URL}?${paramsBusca}`, { headers: { 'User-Agent': MOOVIBE_USER_AGENT } });
    if (!respBusca.ok) {
      const errorText = await respBusca.text().catch(() => 'Unknown error');
      console.error(`[TMDB] Busca falhou com status ${respBusca.status}:`, errorText.substring(0, 300));
      return null;
    }
    const dadosBusca = await respBusca.json();
    const filmes = dadosBusca?.results;
    if (!filmes || filmes.length === 0) return null;

    const filmeBasico = filmes[0];
    const filmeId = filmeBasico.id;
    const paramsDetalhes = new URLSearchParams({ api_key: apiKey, language: tmdbLang });
    const respDetalhes = await fetch(`${TMDB_BASE_URL}/${filmeId}?${paramsDetalhes}`, { headers: { 'User-Agent': MOOVIBE_USER_AGENT } });
    const detalhes = respDetalhes.ok ? await respDetalhes.json() : {};
    let diretor = 'Nao encontrado';
    const respCreditos = await fetch(`${TMDB_BASE_URL}/${filmeId}/credits?api_key=${apiKey}&language=${tmdbLang}`, { headers: { 'User-Agent': MOOVIBE_USER_AGENT } });
    if (respCreditos.ok) {
      const creditos = await respCreditos.json();
      for (const pessoa of (creditos?.crew || [])) {
        if (pessoa.job === 'Director') { diretor = pessoa.name; break; }
      }
    }
    const respImagens = await fetch(`${TMDB_BASE_URL}/${filmeId}/images?api_key=${apiKey}&include_image_language=en,null,pt`, { headers: { 'User-Agent': MOOVIBE_USER_AGENT } });
    const cenas = [];
    let posterUrl = null;
    if (respImagens.ok) {
      const imagens = await respImagens.json();
      // Seleciona melhores backdrops
      const backdrops = imagens?.backdrops || [];
      const melhoresBackdrops = backdrops
        .filter(b => b.file_path)
        .sort((a, b) => {
          const scoreA = (a.vote_average || 0) * (a.vote_count || 0);
          const scoreB = (b.vote_average || 0) * (b.vote_count || 0);
          return scoreB - scoreA;
        })
        .slice(0, 15);
      for (const backdrop of melhoresBackdrops) {
        if (backdrop.file_path) cenas.push(`https://image.tmdb.org/t/p/w780${backdrop.file_path}`);
      }
      // Seleciona o melhor poster usando o seletor inteligente
      const posters = imagens?.posters || [];
      const melhorPoster = selecionarMelhorImagem(posters, lang);
      if (melhorPoster && melhorPoster.file_path) {
        posterUrl = `https://image.tmdb.org/t/p/w500${melhorPoster.file_path}`;
      }
    }
    if (!posterUrl && filmeBasico.poster_path) posterUrl = `https://image.tmdb.org/t/p/w500${filmeBasico.poster_path}`;
    const tagline = (detalhes && typeof detalhes === 'object' && detalhes.tagline) ? detalhes.tagline.trim() : '';

    // Gera tmdb_url a partir do ID
    const tmdbUrl = `https://www.themoviedb.org/movie/${filmeId}`;

    return {
      id_tmdb: filmeId,
      tmdb_url: tmdbUrl,
      titulo_pt: filmeBasico.title,
      titulo_original: filmeBasico.original_title,
      ano: (filmeBasico.release_date || '----').substring(0, 4),
      sinopse: filmeBasico.overview || 'Sem sinopse disponivel.',
      poster: posterUrl,
      diretor,
      imdb_id: detalhes?.imdb_id || null,
      cenas,
      tagline,
    };
  } catch (err) {
    console.error('[TMDB] Erro:', err);
    return null;
  }
}

async function buscarDadosFilmeFallback(nomeFilme, ano, env, lang = 'en') {
  const wikiApi = lang === 'pt-BR' ? WIKIPEDIA_PT_API : WIKIPEDIA_EN_API;
  const wikiLabel = lang === 'pt-BR' ? 'Wikipedia PT' : 'Wikipedia EN';
  console.log(`[FILME FALLBACK] CAMADA 1: ${wikiLabel}...`);
  try {
    const termos = [];
    if (ano) {
      termos.push(`${nomeFilme} (${ano}) filme`);
      termos.push(`${nomeFilme} ${ano} filme`);
    }
    termos.push(`${nomeFilme} filme`);
    termos.push(nomeFilme);
    for (const termo of termos) {
      const url = `${wikiApi}${encodeURIComponent(termo)}`;
      const resp = await fetch(url, { headers: { 'User-Agent': MOOVIBE_USER_AGENT } });
      if (!resp.ok) {
        const errorText = await resp.text().catch(() => 'Unknown error');
        console.error(`[WIKIPEDIA] Falhou com status ${resp.status}:`, errorText.substring(0, 300));
        continue;
      }
      const dados = await resp.json();
      if (dados.type === 'disambiguation') continue;
      if (dados.extract) {
        const sinopse = extrairDuasPrimeirasFrases(dados.extract);
        const diretor = extrairDiretorWikipedia(dados.extract);
        let posterUrl = null;
        if (dados.originalimage && dados.originalimage.source) posterUrl = dados.originalimage.source;
        console.log('[FILME FALLBACK] Wikipedia: Dados encontrados!');
        return { sinopse: sinopse.substring(0, 2000), diretor, poster: posterUrl };
      }
    }
  } catch (err) {
    console.error('[FILME FALLBACK] Wikipedia erro:', err);
  }
  console.log('[FILME FALLBACK] CAMADA 2: Brave Search...');
  try {
    let query = lang === 'pt-BR' ? `${nomeFilme} filme enredo sinopse` : `${nomeFilme} movie plot synopsis`;
    if (ano) query = `${nomeFilme} ${ano} ${lang === 'pt-BR' ? 'filme enredo' : 'movie plot synopsis'}`;
    const resultado = await buscarBrave(query);
    if (resultado) {
      console.log('[FILME FALLBACK] Brave Search: Dados encontrados!');
      return { sinopse: resultado.substring(0, 2000), diretor: 'Disponível na Web', poster: null };
    }
  } catch (err) {
    console.error('[FILME FALLBACK] Brave Search erro:', err);
  }
  console.log('[FILME FALLBACK] CAMADA 3: OpenRouter (fallback final)...');
  if (env.OPENROUTER_API_KEY) {
    try {
      const idiomaPrompt = `in ${getLanguageConfig(lang).aiName}`;
      const prompt = `Generate a brief movie synopsis based on the search context. Return strictly JSON with: 'sinopse' (${idiomaPrompt}), 'diretor', 'poster' (URL or null).`;
      const payload = {
        model: OPENROUTER_MODEL,
        temperature: 0.3,
        max_tokens: 500,
        messages: [{ role: 'user', content: prompt }],
      };
      console.log('\n[DEBUG] Enviando Payload para OpenRouter (FILME FALLBACK):', JSON.stringify(payload, null, 2));
      const resp = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://moovibe.pages.dev',
          'X-Title': 'Moovibe',
        },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) {
        const errorText = await resp.text().catch(() => 'Unknown error');
        console.error(`[OPENROUTER FILME FALLBACK] Falhou com status ${resp.status}:`, errorText.substring(0, 300));
        return null;
      }
      const dados = await resp.json();
      const aiContent = dados?.choices?.[0]?.message?.content;
      if (!aiContent) {
        console.error('[OPENROUTER FILME FALLBACK] OpenRouter não retornou escolhas válidas.');
        return null;
      }
      const texto = aiContent.trim();
      console.log(`[FILME FALLBACK] OpenRouter resposta bruta: ${texto.substring(0, 300)}...`);
      const parsed = extrairJSON(texto);
      if (parsed && typeof parsed === 'object') {
        let poster = parsed.poster;
        if (poster && !String(poster).startsWith('http')) poster = null;
        return {
          sinopse: parsed.sinopse || 'Sinopse indisponível.',
          diretor: parsed.diretor || 'Não encontrado',
          poster,
        };
      }
      return { sinopse: texto.substring(0, 2000), diretor: 'Encontrado via IA', poster: null };
    } catch (err) {
      console.error('[FILME FALLBACK] OpenRouter erro:', err);
    }
  }
  console.log('[FILME FALLBACK] Todas as camadas falharam.');
  return null;
}

function limparHTML(texto) {
  const entidades = { amp: '&', lt: '<', gt: '>', quot: '"', '#x27': "'", '#x2F': '/' };
  return texto
    .replace(/<[^>]*>/g, '')
    .replace(/&([a-zA-Z#0-9]+);/g, (match, entidade) => entidades[entidade] || '')
    .replace(/&#(\d+);/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname.includes('/recommend')) {
    const kv = env.MOOVIBE_DB;
    if (!kv) return jsonResponse([]);
    const slugParam = url.searchParams.get('slug');
    if (slugParam) {
      try {
        const shareData = await kv.get('share:' + slugParam, 'json');
        if (shareData) return jsonResponse(shareData);
        return jsonResponse({ error: { message: 'Link não encontrado ou expirado.' } }, 404);
      } catch (err) {
        console.error('[KV] Falha ao buscar slug:', err);
        return jsonResponse({ error: { message: 'Erro ao buscar link compartilhado.' } }, 500);
      }
    }
    try {
      const listResult = await kv.list({ prefix: 'history:', limit: 20 });
      const keys = listResult.keys || [];
      if (keys.length === 0) return jsonResponse([]);
      const recommendations = await Promise.all(
        keys.map(async (key) => {
          try {
            const raw = await kv.get(key.name, 'json');
            return raw || null;
          } catch (err) {
            console.error('[KV] Falha ao ler chave:', err);
            return null;
          }
        })
      );
      return jsonResponse(recommendations.filter((item) => item !== null));
    } catch (err) {
      console.error('[KV] Falha ao listar histórico:', err);
      return jsonResponse([]);
    }
  }
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

  const startedAt=Date.now();
  let failureEvent={request_id:crypto.randomUUID(),language:'en',songs:[]};
  try {
    const body = await request.json();
    const { nome_musica, artista, lrclib_id, musicas_extras } = body;
    const lang = normalizeLanguage(body.lang);
    failureEvent.language=lang;
    if (!nome_musica || typeof nome_musica !== 'string' || nome_musica.trim().length > 200) return jsonResponse({ error: { message: 'Nome da música inválido.' } }, 400);
    if (artista != null && (typeof artista !== 'string' || artista.length > 200)) return jsonResponse({ error: { message: 'Artista inválido.' } }, 400);
    const musicasExtras = Array.isArray(musicas_extras) ? musicas_extras.map(m=>typeof m==='string'?{title:m,artist:''}:m).filter(m => m&&typeof m.title === 'string' && m.title.trim().length > 0 && m.title.length <= 200).slice(0, 2) : [];

    console.log('\n=== INICIANDO PIPELINE ===');
    const supplied=body.user_lyrics&&typeof body.user_lyrics==='object'?body.user_lyrics:{};
    const declaredInstrumental=body.user_instrumental&&typeof body.user_instrumental==='object'?body.user_instrumental:{};
    const rawSongInputs = [{ title: nome_musica, artist: artista || '',provider:body.provider||'',provider_id:body.provider_id||'',lrclib_id:lrclib_id||null,album:body.album||null,duration:body.duration||null }, ...musicasExtras.map(m => ({ title:m.title,artist:m.artist||'',provider:m.provider||'',provider_id:m.provider_id||'',lrclib_id:m.lrclib_id||null,album:m.album||null,duration:m.duration||null }))];
    const resolved=[];const unresolved=[];
    for(const [index,input] of rawSongInputs.entries()){try{const result=await resolveCanonicalSong(env,input,failureEvent.request_id);if(result.track)resolved.push(result.track);else unresolved.push({...result.unresolved,index})}catch(error){if(String(error?.message||error)==='NOT_A_TRACK')return jsonResponse({error:{code:'NOT_A_TRACK',message:'The Spotify URL is not a track.'}},422);unresolved.push({input:input.title,candidates:[],index})}}
    if(unresolved.length)return jsonResponse({error:{code:'SONG_IDENTITY_REQUIRED',message:'Confirm every song before continuing.',unresolved_songs:unresolved}},422);
    const songInputs=resolved;
    failureEvent.songs=songInputs;
    const songData=[]; const missing=[];
    for(const song of songInputs) {
      let stored=await findSong(env.MOOVIBE_LIBRARY,song); let lyrics=stored?.lyrics||''; let source=stored?.lyrics_source||null; let lyricsStatus=lyrics?'FOUND':'UNCERTAIN'; let instrumentalEvidence=null;
      const identityKey=stored?.canonical_key||canonicalSongKey(song);
      const userValue=supplied[identityKey]||song.user_lyrics;
      const degraded=error=>console.warn(JSON.stringify({event:'persistence_degraded',request_id:failureEvent.request_id,stage:'lyrics_persist',error_code:'D1_WRITE_QUOTA',error_class:error?.constructor?.name||'Error'}));
      if(!lyrics&&userValue){ try { lyrics=validateUserLyrics(userValue); source='user'; lyricsStatus='FOUND'; } catch { return jsonResponse({error:{code:'INVALID_LYRICS',message:'Lyrics must be between 80 and 20000 characters.'}},422); } stored=await persistLyricsBestEffort(env.MOOVIBE_LIBRARY,song,lyrics,source,null,degraded); }
      if(!lyrics&&!declaredInstrumental[identityKey]){ const found=await buscarLetraMusica(song.title,song.artist,env,song.lrclib_id,failureEvent.request_id); lyricsStatus=found?.lyrics_status||'UNCERTAIN'; if(found?.lyrics){lyrics=found.lyrics;source=found.source;if(found.lrclib_id)song.lrclib_id=found.lrclib_id;stored=await persistLyricsBestEffort(env.MOOVIBE_LIBRARY,song,lyrics,source,song.lrclib_id||null,degraded);}else if(found?.lyrics_status==='INSTRUMENTAL_CONFIRMED'){instrumentalEvidence='lrclib';if(found.lrclib_id)song.lrclib_id=found.lrclib_id;} }
      if(declaredInstrumental[identityKey]&&!lyrics){lyricsStatus='NOT_FOUND';instrumentalEvidence='user';}
      const acoustic=await getCachedAudioFeatures(env.MOOVIBE_DB,song,{log:(event,fields)=>console.log(JSON.stringify({event,request_id:failureEvent.request_id,provider:song.provider,provider_id:song.provider_id,source:'reccobeats',...fields}))});
      if(!lyrics&&!instrumentalEvidence){missing.push({song_key:identityKey,title:song.title,artist:song.artist,provider:song.provider,provider_id:song.provider_id,lrclib_id:song.lrclib_id,lyrics_status:lyricsStatus,acoustic_available:hasSufficientAudioFeatures(acoustic)});continue;}
      if(!lyrics&&!hasSufficientAudioFeatures(acoustic))return jsonResponse({error:{code:'INSUFFICIENT_MUSIC_EVIDENCE',message:'There is not enough acoustic information to analyze this instrumental track.',song:{song_key:identityKey,title:song.title,artist:song.artist}}},422);
      if(!stored&&env.MOOVIBE_LIBRARY)try{stored=await ensureSong(env.MOOVIBE_LIBRARY,song);}catch(error){degraded(error);}
      let context=null; const cached=await obterCacheMusica(song,env); if(cached?.contexto)context=cached.contexto;
      else {context=await buscarContextoMusica(song.title,song.artist,env,lyrics,lang);if(!validarContexto(context,lyrics))context=null;await gravarCacheMusica(song,lyrics,context,env);}
      const analysisBasis=lyrics?'LYRICAL':'INSTRUMENTAL_ACOUSTIC';
      console.log(JSON.stringify({event:'lyrics_status_resolved',request_id:failureEvent.request_id,provider:song.provider,provider_id:song.provider_id,status:lyricsStatus}));
      if(instrumentalEvidence)console.log(JSON.stringify({event:'instrumental_evidence_resolved',request_id:failureEvent.request_id,provider:song.provider,provider_id:song.provider_id,status:instrumentalEvidence==='lrclib'?'confirmed':'declared',source:instrumentalEvidence}));
      songData.push({...song,song_id:stored?.id,lyrics:lyrics||null,lyrics_status:lyricsStatus,lyrics_source:source,lyrics_hash:stored?.content_hash,context,analysis_basis:analysisBasis,instrumental_status:instrumentalEvidence==='lrclib'?'CONFIRMED':instrumentalEvidence==='user'?'USER_DECLARED':null,instrumental_evidence:instrumentalEvidence,acoustic_features:acoustic.features,acoustic_source:acoustic.status==='found'?'reccobeats':null});
    }
    if(missing.length)return jsonResponse({error:{code:'LYRICS_REQUIRED',message:'Lyrics could not be found for one or more tracks.',missing_songs:missing}},422);
    const letra=songData[0].lyrics; const contextoExtra=songData[0].context;
    const musicKey=await musicHistoryKey(songData);
    const recommendationHistory=await readRecommendationHistory(env.MOOVIBE_LIBRARY,musicKey);

    const hasInstrumental=songData.some(song=>song.analysis_basis==='INSTRUMENTAL_ACOUSTIC');
    if(hasInstrumental)console.log(JSON.stringify({event:'instrumental_analysis_started',request_id:failureEvent.request_id,status:'started'}));
    const catalog = await recommendFromCatalog({ env, songs: songData, lyrics: letra, context: contextoExtra, lang, history:recommendationHistory, requestId:failureEvent.request_id });
    if(hasInstrumental)console.log(JSON.stringify({event:'instrumental_analysis_completed',request_id:catalog.request_id,status:'completed'}));
    const dadosFilme = movieToLegacy(catalog.primary);
    const nomeFilme = dadosFilme.titulo_pt;
    const anoFilme = dadosFilme.ano;
    const justificativa = catalog.curation.justification;
    const vibeTitle = catalog.curation.vibe_title || 'VIBE CINEMATICA';
    const tags = catalog.curation.tags || ['UNICO', 'ESSENCIAL'];
    const recomendacaoIA = {
      citacoes: extrairQuotesDaLetra(letra, 3),
      alternativas: catalog.alternatives.map((movie, index) => ({
        chamada: catalog.curation.alternative_calls?.[index] || '',
        titulo: movie.title,
        ano: movie.release_year || '',
        diretor: movie.director || '',
        _catalog: movie,
      })),
    };

    let quotes = recomendacaoIA.citacoes || [];
    const QUOTES_PADRAO = ['Cinema is magic.', 'Every film is a journey.', 'Lights, camera, action!'];
    const isQuotesPadrao = !Array.isArray(quotes) || quotes.length < 3 || JSON.stringify(quotes.slice(0, 3)) === JSON.stringify(QUOTES_PADRAO);
    if (isQuotesPadrao || quotes.length < 3) {
      const quotesDaLetra = extrairQuotesDaLetra(letra, 3);
      if (quotesDaLetra.length >= 3) quotes = quotesDaLetra;
      else if (!Array.isArray(quotes) || quotes.length < 3) quotes = [...QUOTES_PADRAO];
    }
    if (isQuotesPadrao && dadosFilme && dadosFilme.tagline) {
      quotes = [dadosFilme.tagline, quotes[1], quotes[2]];
    }
    quotes = quotes.slice(0, 3);
    // Busca capa e preview de forma independente (música principal)
    const capaDados = await buscarCapaMusica(songInputs[0].title,songInputs[0].artist,songInputs[0]);
    const coverUrl = capaDados?.coverUrl || '';
    const previewUrl = capaDados?.previewUrl || null;
    const coverSource = capaDados?.coverSource || null;
    const previewSource = capaDados?.previewSource || null;

    // Busca capa e preview para cada música extra (até 3 no total)
    const publicLyrics=(item)=>({lyrics_available:Boolean(item?.lyrics),lyrics_status:item?.lyrics_status||null,lyrics_source:item?.lyrics_source||null,lyrics_preview:item?.lyrics_source&&item.lyrics_source!=='user'?formatLyricsPreview(item.lyrics,280):null,lyrics_url:null,analysis_basis:item?.analysis_basis||'LYRICAL',acoustic_source:item?.acoustic_source||null,instrumental_status:item?.instrumental_status||null});
    const songs = [{...songInputs[0],cover_url:coverUrl,cover_source:coverSource,audio_preview_url:previewUrl,...publicLyrics(songData[0])}];
    if (songInputs.length > 1) {
      for (const extra of songInputs.slice(1)) {
        const extraCapa = await buscarCapaMusica(extra.title, extra.artist||'',extra);
        songs.push({
          ...extra,
          title: extra.title,
          artist: extra.artist||'',
          cover_url: extraCapa?.coverUrl || '',
          cover_source: extraCapa?.coverSource || null,
          audio_preview_url: extraCapa?.previewUrl || null,
          ...publicLyrics(songData[songs.length]),
        });
      }
    }

    // Gera tmdb_url independente de imdb_id
    const tmdbUrl = dadosFilme?.tmdb_url || (dadosFilme?.id_tmdb ? `https://www.themoviedb.org/movie/${dadosFilme.id_tmdb}` : null);

    // Gera imdb_url com fallback para /find apenas se não tiver imdb_id
    const imdbUrl = dadosFilme?.imdb_id
      ? `https://www.imdb.com/title/${dadosFilme.imdb_id}/`
      : `https://www.imdb.com/find?q=${encodeURIComponent(nomeFilme)}`;

    const letterboxdUrl = dadosFilme?.id_tmdb
      ? `https://letterboxd.com/tmdb/${dadosFilme.id_tmdb}`
      : `https://letterboxd.com/search/${encodeURIComponent(nomeFilme)}/`;

    // Alternativas já foram validadas contra o candidate set e vêm do D1.
    const alternativas = Array.isArray(recomendacaoIA.alternativas) ? recomendacaoIA.alternativas : [];
    const alternativasComPoster = [];
    if (alternativas.length > 0) {
      for (const alt of alternativas) {
        const altTitulo = sanitizarTituloFilme(alt?.titulo || '');
        if (!altTitulo) continue;
        const altDetalhes = alt._catalog ? movieToLegacy(alt._catalog) : null;
        const altAno = alt?.ano || (altDetalhes?.ano || '');
        alternativasComPoster.push({
          chamada: alt?.chamada || '',
          tmdb_id: altDetalhes?.id_tmdb || null,
          titulo: altTitulo,
          ano: altAno,
          diretor: alt?.diretor || (altDetalhes?.diretor || ''),
          poster_url: altDetalhes?.poster || '',
          imdb_url: altDetalhes?.imdb_id
            ? `https://www.imdb.com/title/${altDetalhes.imdb_id}/`
            : `https://www.imdb.com/find?q=${encodeURIComponent(altTitulo + (altAno ? ' ' + altAno : ''))}`,
          letterboxd_url: altDetalhes?.id_tmdb
            ? `https://letterboxd.com/tmdb/${altDetalhes.id_tmdb}`
            : `https://letterboxd.com/search/${encodeURIComponent(altTitulo + (altAno ? ' ' + altAno : ''))}/`,
        });
      }
    }

    const slug = slugify(nomeFilme + '-' + nome_musica + '-' + catalog.request_id.slice(0,8));
    const resposta = {
      request_id: catalog.request_id,
      song: songInputs[0].title,
      artist: songInputs[0].artist,
      songs,
      share_slug: slug,
      movie: {
        title: dadosFilme?.titulo_pt || nomeFilme,
        original_title: dadosFilme?.titulo_original || nomeFilme,
        release_year: dadosFilme?.ano || anoFilme || 'Nao informado',
        director: dadosFilme?.diretor || 'Nao encontrado',
        synopsis: dadosFilme?.sinopse || 'Sinopse nao disponivel.',
        poster_url: dadosFilme?.poster || '',
        cover_url: coverUrl,
        audio_preview_url: previewUrl,
        cover_source: coverSource,
        preview_source: previewSource,
        stills: dadosFilme?.cenas || [],
        quotes,
        ai_explanation: `<p>${justificativa}</p>`,
        vibe_title: vibeTitle,
        tags,
        alternatives: alternativasComPoster,
        tmdb_id: dadosFilme?.id_tmdb || null,
        tmdb_url: tmdbUrl,
        imdb_url: imdbUrl,
        letterboxd_url: letterboxdUrl,
        tiktok_url: `https://www.tiktok.com/search?q=${encodeURIComponent(nomeFilme + ' edit')}`,
      },
    };
    await recordRecommendation(env,{request_id:catalog.request_id,music_key:musicKey,language:lang,songs:songData.map(s=>({title:s.title,artist:s.artist,provider:s.provider,provider_id:s.provider_id,lrclib_id:s.lrclib_id,lyrics_source:s.lyrics_source})),primary_tmdb_id:dadosFilme?.id_tmdb,alternatives:alternativasComPoster,candidate_count:catalog.candidate_count,...catalog.diagnostics,duration_ms:Date.now()-startedAt,cache_hit:0,success:1});
    await storeHistory({ song:songInputs[0].title,artist:songInputs[0].artist,movie:resposta.movie }, env);
    await storeShare(slug, resposta, env);
    console.log('\n=== PIPELINE CONCLUÍDA COM SUCESSO ===');
    console.log(`[SHARE] Slug gerado: ${slug}`);
    return jsonResponse(resposta, 200);
  } catch (error) {
    const classified=classifyRecommendationError(error);
    console.error(JSON.stringify({event:'recommendation_failed',request_id:failureEvent.request_id,stage:classified.stage,error_class:error?.constructor?.name||'Error',error_code:classified.code,safe_message:classified.safeMessage,duration_ms:Date.now()-startedAt,canonical_songs:failureEvent.songs?.map(s=>({title:s.title,artist:s.artist,provider:s.provider,provider_id:s.provider_id}))}));
    await recordRecommendation(env,{...failureEvent,duration_ms:Date.now()-startedAt,success:0,error_code:classified.code,error_message:classified.safeMessage});
    const status = ['D1_QUOTA_EXCEEDED','D1_READ_FAILED','GEMINI_UNAVAILABLE','TEXT_GENERATION_UNAVAILABLE','EMBEDDING_FAILED','VECTOR_QUERY_FAILED'].includes(classified.code) ? 503 : 500;
    const provider = classified.code.startsWith('D1_') ? 'd1'
      : classified.code === 'TEXT_GENERATION_UNAVAILABLE' ? 'multiple'
      : classified.code === 'GEMINI_UNAVAILABLE' ? 'gemini'
      : classified.code === 'VECTOR_QUERY_FAILED' ? 'vectorize' : undefined;
    return jsonResponse({ request_id: failureEvent.request_id, error: {
      message: classified.safeMessage, code: classified.code, stage: classified.stage, provider,
    } }, status);
  }
}

export function classifyRecommendationError(error){
  const message=String(error?.message||error||'');
  const result=error?.name==='RecommendationGenerationError'?{code:'TEXT_GENERATION_UNAVAILABLE',stage:error.stage||'song_profile',safeMessage:'Text generation is temporarily unavailable from all configured providers.'}
    :/no such column|has no column named|SQLITE_ERROR.*column/i.test(message)?{code:'D1_SCHEMA_MISMATCH',stage:'catalog_read',safeMessage:'The D1 schema is incompatible with this application version.'}
    :String(error?.code)==='7500'||/D1.*(?:quota|limit)|rows? (?:read|written).*limit/i.test(message)?{code:'D1_QUOTA_EXCEEDED',stage:'catalog_read',safeMessage:'D1 quota is temporarily unavailable.'}
    :/CATALOG_TOO_SMALL/.test(message)?{code:'CATALOG_TOO_SMALL',stage:'candidate_generation',safeMessage:'The eligible catalog is too small.'}
    :/vector/i.test(message)?{code:'VECTOR_QUERY_FAILED',stage:'candidate_generation',safeMessage:'Vector candidate retrieval failed.'}
    :/embed/i.test(message)?{code:'EMBEDDING_FAILED',stage:'song_embedding',safeMessage:'Song embedding failed.'}
    :error?.provider==='gemini'||/gemini/i.test(message)?{code:'GEMINI_UNAVAILABLE',stage:error?.stage||'song_profile',safeMessage:'The AI provider is temporarily unavailable.'}
    :/D1|database/i.test(message)?{code:'D1_READ_FAILED',stage:'catalog_read',safeMessage:'The catalog database could not be read.'}
    :{code:'UNKNOWN',stage:'unknown',safeMessage:'Recommendation failed unexpectedly.'};
  return result;
}

async function recordRecommendation(env,event) {
  if(!env.MOOVIBE_LIBRARY)return;
  try { await env.MOOVIBE_LIBRARY.prepare(`INSERT INTO recommendation_events(request_id,music_key,language,songs_json,primary_tmdb_id,alternatives_json,candidate_count,semantic_count,numeric_count,union_count,final_count,keyword_fallback_count,duration_ms,cache_hit,success,error_code,error_message,top_candidates_json,metadata_count,textual_only_count,retrieval_failures_json,finalist_processing_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(event.request_id,event.music_key||null,event.language,JSON.stringify(event.songs||[]),event.primary_tmdb_id||null,JSON.stringify(event.alternatives||[]),event.candidate_count||null,event.semantic_count||null,event.numeric_count||null,event.union_count||null,event.final_count||null,event.keyword_fallback_count||0,event.duration_ms||null,event.cache_hit||0,event.success?1:0,event.error_code||null,event.error_message||null,JSON.stringify(event.top||[]).slice(0,20000),event.metadata_count||0,event.textual_only_count||0,JSON.stringify(event.retrieval_failures||[]),JSON.stringify(event.finalist_processing||{})).run(); } catch(error) { console.error(JSON.stringify({event:'recommendation_history_degraded',stage:'history_write',error_code:'D1_HISTORY_WRITE_FAILED',error_class:error?.constructor?.name||'Error'})); }
}

async function storeHistory(payload, env) {
  try {
    const kv = env.MOOVIBE_DB;
    if (!kv) return;
    const key = `history:${Date.now()}:${crypto.randomUUID().slice(0,8)}`;
    await kv.put(key, JSON.stringify(payload), { expirationTtl: 60 * 60 * 24 * 30 });
  } catch (err) {
    console.error('[HISTORY] Falha ao salvar:', err);
  }
}

async function storeShare(slug, payload, env) {
  try {
    const kv = env.MOOVIBE_DB;
    if (!kv) return;
    await kv.put('share:' + slug, JSON.stringify(payload), { expirationTtl: 60 * 60 * 24 * 30 });
    console.log(`[SHARE] Salvo no KV: share:${slug}`);
  } catch (err) {
    console.error('[SHARE] Falha ao salvar:', err);
  }
}

async function listHistory(env) {
  try {
    const kv = env.MOOVIBE_DB;
    if (!kv) return [];
    const list = await kv.list({ prefix: 'history:', limit: 100, reverse: true });
    const items = [];
    for (const entry of list.keys || []) {
      const raw = await kv.get(entry.name, 'json');
      if (raw) items.push(raw);
    }
    return items.slice(0, 25);
  } catch (err) {
    console.error('[HISTORY] Falha ao listar:', err);
    return [];
  }
}
