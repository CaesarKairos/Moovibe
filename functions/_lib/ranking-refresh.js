import { LRCLIB_SEARCH_URL, lrclibHeaders, lrclibThrottle } from './lrclib.js';
import { scoreTrackMatch, selectBestTrack } from './music-match.js';
import { updateTopGlobal } from './top-global.js';

export const REFRESH_STATUS = 'ranking:spotify:global:status:v2';
export const RANKING_CRON = '0 3 * * *';
export const GLOBAL_PLAYLIST_ID = '37i9dQZEVXbMDoHDwVN2tF';
const PLAYLIST_URL = `https://open.spotify.com/embed/playlist/${GLOBAL_PLAYLIST_ID}`;
const APPLE_SEARCH_URL = 'https://itunes.apple.com/search';

const largeAppleArtwork = value => String(value||'').replace(/\d+x\d+bb(?=\.[a-z]+(?:\?|$))/i,'600x600bb');

export async function appleArtworkForTrack(track) {
  const url=new URL(APPLE_SEARCH_URL);
  url.searchParams.set('term',`${track.title} ${track.artist}`);
  url.searchParams.set('entity','song');url.searchParams.set('limit','20');url.searchParams.set('country','US');
  const response=await fetch(url,{headers:{accept:'application/json'},signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw Error(`APPLE_SEARCH_HTTP_${response.status}`);
  const data=await response.json();
  const best=selectBestTrack(track,(Array.isArray(data?.results)?data.results:[]).map(item=>({
    ...item,title:item.trackName,artist:item.artistName,album:item.collectionName,
    duration:item.trackTimeMillis?item.trackTimeMillis/1000:null
  })));
  const cover=largeAppleArtwork(best?.artworkUrl100);
  return /^https:\/\/[^/]*\.mzstatic\.com\//i.test(cover)?cover:null;
}

export async function spotifyArtworkForTrack(track) {
  if(!/^[A-Za-z0-9]{22}$/.test(String(track?.spotify_id||'')))return null;
  const url=`https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${track.spotify_id}`)}`;
  const response=await fetch(url,{headers:{accept:'application/json'},signal:AbortSignal.timeout(10000)});
  if(!response.ok)return null;
  const cover=String((await response.json())?.thumbnail_url||'');
  return /^https:\/\/(?:i\.scdn\.co\/image|image-cdn-ak\.spotifycdn\.com\/image)\/[a-f\d]{40}$/i.test(cover)?cover:null;
}

export async function enrichAppleArtwork(tracks) {
  const enriched=[];
  for(let offset=0;offset<tracks.length;offset+=5){
    const batch=tracks.slice(offset,offset+5);
    enriched.push(...await Promise.all(batch.map(async track=>{
      try{return {...track,cover:await appleArtworkForTrack(track)||await spotifyArtworkForTrack(track)}}catch{return track}
    })));
  }
  return enriched;
}

export function normalizeSpotifyGlobal(data, now = new Date()) {
  const entity=data?.props?.pageProps?.state?.data?.entity;
  const raw = entity?.id===GLOBAL_PLAYLIST_ID&&entity?.name==='Top 50 - Global'&&Array.isArray(entity?.trackList)?entity.trackList:[];
  if (raw.length !== 50) throw Error('EXPECTED_50_TRACKS');
  const ids = new Set();
  const tracks = raw.map((item,index) => {
    const spotify_id=String(item?.uri||'').match(/^spotify:track:([A-Za-z0-9]{22})$/)?.[1];
    const title=String(item?.title||'').trim(),artist=String(item?.subtitle||'').split(/,|\u00a0/)[0].trim();
    if (!spotify_id || ids.has(spotify_id) || !title || !artist) throw Error('INVALID_SPOTIFY_TRACK');
    ids.add(spotify_id);
    return {position:index+1,spotify_id,title,artist,cover:null,lrclib_id:null};
  });
  return {action:'import',authorized:true,source:'playlist',reference_date:now.toISOString().slice(0,10),tracks};
}

async function globalPlaylist(env, now) {
  const response=await fetch(PLAYLIST_URL,{headers:{'user-agent':'Mozilla/5.0 (compatible; Moovibe/1.0)'},signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error(`SPOTIFY_PLAYLIST_HTTP_${response.status}`);
  const html=await response.text(),start=html.indexOf('{',html.indexOf('__NEXT_DATA__')),end=html.indexOf('</script>',start);
  if(start<0||end<0)throw Error('INVALID_SPOTIFY_EMBED');
  return normalizeSpotifyGlobal(JSON.parse(html.slice(start,end)),now);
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
    input.tracks=await enrichAppleArtwork(input.tracks);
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
    status.artwork_source='apple';
    status.artwork_count=input.tracks.filter(track=>track.cover).length;
    if(!status.top_three_ready)throw Error('TOP_THREE_MOVIES_PENDING');
    status.last_success=new Date().toISOString();
  }catch(error){status.error=/^[A-Z][A-Z_0-9]+$/.test(String(error?.message||error))?String(error.message):'GLOBAL_REFRESH_FAILED';}
  await ranking.put(REFRESH_STATUS,JSON.stringify(status));
  return status;
}
