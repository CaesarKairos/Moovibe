import {afterEach,describe,expect,it,vi} from 'vitest';
import {appleArtworkForTrack,enrichAppleArtwork,GLOBAL_PLAYLIST_ID,normalizeSpotifyGlobal,RANKING_CRON,REFRESH_STATUS,spotifyArtworkForTrack} from '../functions/_lib/ranking-refresh.js';

const spotifyTrack=(n:number)=>({uri:`spotify:track:${String(n).padStart(22,'0')}`,title:`Track ${n}`,subtitle:`Artist ${n}`});
const feed=(items:ReturnType<typeof spotifyTrack>[])=>({props:{pageProps:{state:{data:{entity:{id:GLOBAL_PLAYLIST_ID,name:'Top 50 - Global',trackList:items}}}}}});

describe('Spotify Global daily ranking',()=>{
  afterEach(()=>vi.unstubAllGlobals());
  it('normalizes exactly 50 unique global playlist positions',()=>{
    const result=normalizeSpotifyGlobal(feed(Array.from({length:50},(_,i)=>spotifyTrack(i+1))),new Date('2026-12-02T09:00:00Z'));
    expect(result).toMatchObject({action:'import',authorized:true,source:'playlist',reference_date:'2026-12-02'});
    expect(result.tracks).toHaveLength(50);
    expect(result.tracks[0]).toMatchObject({position:1,spotify_id:'0000000000000000000001',title:'Track 1',artist:'Artist 1'});
  });

  it('rejects incomplete or duplicate provider rankings and exposes daily configuration',()=>{
    expect(()=>normalizeSpotifyGlobal(feed([]))).toThrow('EXPECTED_50_TRACKS');
    const items=Array.from({length:50},(_,i)=>spotifyTrack(i+1));items[1]=items[0];
    expect(()=>normalizeSpotifyGlobal(feed(items))).toThrow('INVALID_SPOTIFY_TRACK');
    expect(GLOBAL_PLAYLIST_ID).toBe('37i9dQZEVXbMDoHDwVN2tF');
    expect(RANKING_CRON).toBe('0 3 * * *');
    expect(REFRESH_STATUS).toContain('global');
  });

  it('keeps Spotify ranking identity but obtains matched artwork from Apple',async()=>{
    const fetchMock=vi.fn(async()=>new Response(JSON.stringify({results:[
      {trackName:'Wrong Song',artistName:'Other Artist',artworkUrl100:'https://is1-ssl.mzstatic.com/image/thumb/wrong/100x100bb.jpg'},
      {trackName:'Track 1',artistName:'Artist 1',artworkUrl100:'https://is1-ssl.mzstatic.com/image/thumb/right/100x100bb.jpg'},
    ]}),{status:200}));
    vi.stubGlobal('fetch',fetchMock);
    await expect(appleArtworkForTrack({title:'Track 1',artist:'Artist 1'})).resolves.toBe('https://is1-ssl.mzstatic.com/image/thumb/right/600x600bb.jpg');
    expect(String((fetchMock.mock.calls as any[][])[0][0])).toContain('itunes.apple.com/search');
  });

  it('does not break the chart when Apple has no safe match',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify({results:[]}),{status:200})));
    const tracks=await enrichAppleArtwork([{position:1,spotify_id:'0000000000000000000001',title:'Track 1',artist:'Artist 1',cover:null}]);
    expect(tracks[0]).toMatchObject({spotify_id:'0000000000000000000001',cover:null});
  });

  it('uses exact Spotify identity as artwork fallback',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify({thumbnail_url:'https://image-cdn-ak.spotifycdn.com/image/0123456789abcdef0123456789abcdef01234567'}),{status:200})));
    await expect(spotifyArtworkForTrack({spotify_id:'0000000000000000000001'})).resolves.toContain('spotifycdn.com/image/');
  });
});
