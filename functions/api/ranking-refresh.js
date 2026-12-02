import { refreshGlobalRanking } from '../_lib/ranking-refresh.js';

export async function onRequestPost({request,env}){
  if(!env.RANKING_REFRESH_TOKEN)return Response.json({error:'ranking_refresh_secret_missing'},{status:503});
  if(String(request.headers.get('x-ranking-refresh-token')||'').trim()!==String(env.RANKING_REFRESH_TOKEN).trim())
    return Response.json({error:'unauthorized'},{status:401});
  const result=await refreshGlobalRanking(env);
  return Response.json(result,{status:result.error?503:200,headers:{'cache-control':'no-store'}});
}
