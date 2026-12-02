import {describe,expect,it} from 'vitest';
import {GLOBAL_PLAYLIST_ID,normalizeSpotifyGlobal,RANKING_CRON,REFRESH_STATUS} from '../functions/_lib/ranking-refresh.js';

const spotifyTrack=(n:number)=>({track:{id:String(n).padStart(22,'0'),name:`Track ${n}`,artists:[{name:`Artist ${n}`}],
  album:{name:'Album',images:[{url:`https://i.scdn.co/image/${String(n).padStart(40,'0')}`,width:300}],external_urls:{}},
  external_urls:{spotify:`https://open.spotify.com/track/${String(n).padStart(22,'0')}`},duration_ms:180000}});

describe('Spotify Global daily ranking',()=>{
  it('normalizes exactly 50 unique global playlist positions',()=>{
    const result=normalizeSpotifyGlobal({items:Array.from({length:50},(_,i)=>spotifyTrack(i+1))},new Date('2026-12-02T09:00:00Z'));
    expect(result).toMatchObject({action:'import',authorized:true,source:'playlist',reference_date:'2026-12-02'});
    expect(result.tracks).toHaveLength(50);
    expect(result.tracks[0]).toMatchObject({position:1,spotify_id:'0000000000000000000001',title:'Track 1',artist:'Artist 1'});
  });

  it('rejects incomplete or duplicate provider rankings and exposes daily configuration',()=>{
    expect(()=>normalizeSpotifyGlobal({items:[]})).toThrow('EXPECTED_50_TRACKS');
    const items=Array.from({length:50},(_,i)=>spotifyTrack(i+1));items[1]=items[0];
    expect(()=>normalizeSpotifyGlobal({items})).toThrow('INVALID_SPOTIFY_TRACK');
    expect(GLOBAL_PLAYLIST_ID).toBe('37i9dQZEVXbMDoHDwVN2tF');
    expect(RANKING_CRON).toBe('0 9 * * *');
    expect(REFRESH_STATUS).toContain('global');
  });
});
