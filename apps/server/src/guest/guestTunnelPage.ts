export const joinPage = (tenant: boolean) => `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Join a shared thread · D3</title>
<style>
:root{color-scheme:light dark;font:16px/1.5 system-ui;background:light-dark(#f6f7fa,#121315);color:light-dark(#202124,#f7f7f8)}
body{margin:0;display:grid;min-height:100svh;place-items:center}
main{max-width:360px;margin:16px;padding:28px;background:light-dark(white,#1d1e22);border:1px solid #8884;border-radius:18px}
small{font-weight:600;color:light-dark(#5741ab,#b6a8ff)}
h1{font-size:23px;letter-spacing:-.6px;margin:24px 0 8px}p{margin:0 0 22px;opacity:.8}
button,input{box-sizing:border-box;width:100%;border-radius:9px;padding:12px;font:inherit}
button{background:#6048c7;color:white;border:0;cursor:pointer;font-weight:600}button:disabled{opacity:.6}
input{margin-bottom:12px;border:1px solid #8886}
strong{display:block;letter-spacing:4px;font: bold 26px monospace;text-align:center;margin:20px 0}
aside{font-size:14px;margin-top:12px}
</style>
<main><small>D3 · ${tenant ? "Organization guest" : "Local demo · Sign-in skipped"}</small>
<h1>Join a shared thread</h1><p>The host must approve this browser before you can see the conversation.</p>
<input aria-label="Invitation link" placeholder="Paste your original invitation link" hidden>
<strong></strong><button>Request access</button><aside role="status"></aside></main>
<script>
const find=s=>document.querySelector(s), button=find('button'), input=find('input'), statusLine=find('aside');
const invite=location.hash.slice(1);
history.replaceState(null,'','/join');
input.hidden=!!invite;
let ticket;
button.onclick=async()=>{
 button.disabled=true;
 try{
 const response=await fetch(ticket?'/claim':'/request',{method:'POST',redirect:'error',headers:ticket?{'x-guest-ticket':ticket}:{'x-guest-invite':invite||input.value.trim().split('#').pop()}});
 if(response.status===202){statusLine.textContent='Still waiting for approval.';return}
 if(!response.ok){statusLine.textContent='This invitation is invalid or already used.';return}
 if(ticket){location.replace(response.headers.get('x-guest-path'));return}
 const data=await response.json();ticket=data.ticket;input.remove();find('strong').textContent=data.code;
 find('h1').textContent='Waiting for approval';
 find('p').textContent='Send this code to the host in a trusted conversation. Keep this tab open.';
 button.textContent='Continue after approval';statusLine.textContent='';
 }catch{statusLine.textContent='Cannot reach the host. Sharing may have ended.'}finally{button.disabled=false}
};
</script></html>`;
