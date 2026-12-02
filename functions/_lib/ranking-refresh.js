import { getSpotifyAccessToken, mapSpotifyTrack } from './spotify.js';
import { LRCLIB_SEARCH_URL, lrclibHeaders, lrclibThrottle } from './lrclib.js';
import { scoreTrackMatch } from './music-match.js';
import { updateTopGlobal } from './top-global.js';

export const REFRESH_STATUS = 'ranking:spotify:global:status:v2';
export const RANKING_CRON = '0 9 * * *';
export const GLOBAL_PLAYLIST_ID = '37i9dQZEVXbMDoHDwVN2tF';
const PLAYLIST_URL = `https://api.spotify.com/v1/playlists/${GLOBAL_PLAYLIST_ID}/tracks?limit=50`;

export function normalizeSpotifyGlobal(data, now = new Date()) {
  const raw = Array.isArray(data?.items) ? data.items : [];
  if (raw.length !== 50) throw Error('EXPECTED_50_TRACKS');
  const ids = new Set();
  const tracks = raw.map((item,index) => {
    const mapped=mapSpotifyTrack(item?.track);
    if (!mapped.provider_id || ids.has(mapped.provider_id) || !mapped.title || !mapped.artist) throw Error('INVALID_SPOTIFY_TRACK');
    ids.add(mapped.provider_id);
    return {position:index+1,spotify_id:mapped.provider_id,title:mapped.title,artist:mapped.artist,
      cover:mapped.album_image_url||null,lrclib_id:null};
  });
  return {action:'import',authorized:true,source:'playlist',reference_date:now.toISOString().slice(0,10),tracks};
}

async function globalPlaylist(env, now) {
  const token=await getSpotifyAccessToken(env);
  const response=await fetch(PLAYLIST_URL,{headers:{authorization:`Bearer ${token}`},signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error(`SPOTIFY_PLAYLIST_HTTP_${response.status}`);
  return normalizeSpotifyGlobal(await response.json(),now);
}

async function lyricsIdentity(track) {
  await lrclibThrottle();
  const url=new URL(LRCLIB_SEARCH_URL);url.searchParams.set('track_name',track.title);url.searchParams.set('artist_name',track.artist);
  const response=await fetch(url,{headers:lrclibHeaders(),signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw Error('LRCLIB_UNAVAILABLE');
  const candidates=await response.json();
  const best=(Array.isArray(candidates)?candidates:[]).filter(item=>item?.plainLyrics&&item?.id!=null)
    .map(item=>({item,score:scoreTrackMatch(track,{title:item.trackName,artist:item.artistName})}))
    .sort((a,b)=>b.score-a.score)[0];
  if(!best||best.score<.82)throw Error('LRCLIB_EVIDENCE_UNAVAILABLE');
  return String(best.item.id);
}

export async function refreshGlobalRanking(env, now = new Date()) {
  const ranking=env.MOOVIBE_RANKING||env.MOOVIBE_DB;
  const status={source:'spotify',region:'GLOBAL',last_attempt:now.toISOString(),last_success:null,count:0,error:null,cron:RANKING_CRON,top_three_ready:false};
  try{
    const input=await globalPlaylist(env,now);
    for(const track of input.tracks.slice(0,3))track.lrclib_id=await lyricsIdentity(track);
    await updateTopGlobal(env,input);
    for(let i=0;i<3;i++){
      const current=await env.MOOVIBE_LIBRARY.prepare('SELECT COUNT(*) n FROM top_global_tracks WHERE position BETWEEN 1 AND 3 AND tmdb_id IS NOT NULL').first();
      if(Number(current?.n)===3)break;
      await updateTopGlobal(env,{action:'process'});
    }
    const ready=await env.MOOVIBE_LIBRARY.prepare('SELECT COUNT(*) n FROM top_global_tracks WHERE position BETWEEN 1 AND 3 AND tmdb_id IS NOT NULL').first();
    status.top_three_ready=Number(ready?.n)===3;
    status.count=input.tracks.length;
    if(!status.top_three_ready)throw Error('TOP_THREE_MOVIES_PENDING');
    status.last_success=new Date().toISOString();
  }catch(error){status.error=/^[A-Z][A-Z_0-9]+$/.test(String(error?.message||error))?String(error.message):'GLOBAL_REFRESH_FAILED';}
  await ranking.put(REFRESH_STATUS,JSON.stringify(status));
  return status;
}
