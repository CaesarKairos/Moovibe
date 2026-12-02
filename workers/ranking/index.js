export default {
  async scheduled(_controller,env){
    const response=await fetch(env.RANKING_REFRESH_URL,{method:'POST',headers:{'x-ranking-refresh-token':String(env.RANKING_REFRESH_TOKEN||'').trim()},signal:AbortSignal.timeout(120000)});
    const result=await response.json().catch(()=>({error:`HTTP_${response.status}`}));
    console.log(JSON.stringify({event:'ranking_refresh',status:response.status,...result}));
    if(!response.ok)throw Error(result.error||`HTTP_${response.status}`);
  }
};
