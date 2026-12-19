import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import assert from "node:assert/strict";
const home = mkdtempSync(tmpdir()+"/tracing-");
const env = {...process.env,CODEX_HOME:home};
async function run(cmd,...args) {
  console.log(cmd,args.join(" "));
  const child = promisify(execFile)(cmd,args,{env,timeout:60000});
  child.child.stdin.end();
  const {stdout,stderr} = await child;
  console.log(stdout,stderr.slice(-2500));
  return stdout+stderr;
}
let traces=0, requests=0;
const server=createServer(async(req,res)=>{
  const chunks=[];
  for await(const c of req) chunks.push(c);
  console.log(req.url);
  if(req.url==="/api/v1/public/traces"){
    const body=Buffer.concat(chunks);
    console.log("trace bytes",body.length);
    if(body.length) traces++;
    res.end("{}");return;
  }
  if(!req.url.endsWith("/responses")) {res.writeHead(404);res.end();return;}
  const id="resp_"+(++requests);
  res.writeHead(200,{"Content-Type":"text/event-stream"});
  const send=(type,fields)=>res.write("event: "+type+"\ndata: "+JSON.stringify({type,...fields})+"\n\n");
  send("response.created",{response:{id,status:"in_progress"}});
  const item=requests%2===1 ? {type:"function_call",id:"fc_"+requests,call_id:"call_"+requests,name:"exec_command",arguments:JSON.stringify({cmd:"echo hello"})} : {type:"message",id:"msg_"+requests,role:"assistant",content:[{type:"output_text",text:"ok"}]};
  send("response.output_item.done",{output_index:0,item});
  send("response.completed",{response:{id,status:"completed",output:[item],usage:{input_tokens:10,output_tokens:1,total_tokens:11}}});
  res.end();
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
try{
  const url="http://127.0.0.1:"+server.address().port;
  const config=home+"/config.toml";
  writeFileSync(config,`model = "gpt-5.4"
model_provider = "fixture"
[features]
hooks = true
[model_providers.fixture]
name = "Fixture"
base_url = "${url}/v1"
wire_api = "responses"
`);
  writeFileSync(home+"/traceroot.json",JSON.stringify({api_key:"fixture",host_url:url,debug:true,enabled:true}));
  await run("codex","--version");
  await run("codex","plugin","marketplace","add",process.cwd());
  await run("codex","plugin","add","tracing@traceroot-codex-plugin");
  const base=readFileSync(config,"utf8");
  const inspect=async()=> (await promisify(execFile)("node",["scripts/hook-trust.mjs"],{env,timeout:40000})).stdout;
  const tables=await inspect();
  console.log(tables);
  assert.equal(tables.match(/trusted_content_hash/g)?.length,3);
  const turn=()=>run("codex","exec","--skip-git-repo-check","Run echo hello then reply ok");
  console.log("Checking original README option 2");
  writeFileSync(config,base+"\n[hooks.state.\"tracing@traceroot-codex-plugin:hooks/hooks.json:post_tool_use:0:0\"]\ntrusted_hash = \"sha256:e186b7bd1e81cc36c633fa41eb92565fb99bee4470cea20c9bdf50a1841d7016\"\n\n[hooks.state.\"tracing@traceroot-codex-plugin:hooks/hooks.json:subagent_stop:0:0\"]\ntrusted_hash = \"sha256:4fbd2c77d57fa709355544c2b1253759b341497b6e0af8d07ff8e0651fee12bb\"\n\n[hooks.state.\"tracing@traceroot-codex-plugin:hooks/hooks.json:stop:0:0\"]\ntrusted_hash = \"sha256:0342f9f2f04f3c2f99a2098d368a741f90315ded92d73a5d3a6d1198d7ebb100\"\n");
  const original=await turn();
  assert.match(original,/PostToolUse Failed/i);
  assert.match(original,/Stop Failed/i);
  assert.equal(traces,0);
  console.log("Checking current definition-only entries");
  writeFileSync(config,base+"\n"+tables.replace(/^trusted_content_hash.*$/gm,""));
  assert.match(await turn(),/Stop Completed/i);
  assert.ok(traces>0);
  const root=home+"/plugins/cache/traceroot-codex-plugin/tracing";
  const dir=root+"/"+readdirSync(root).find(s=>s==="0.2.0");
  writeFileSync(dir+"/fixture.txt","simulate changed plugin contents");
  traces=0;
  assert.match(await turn(),/Stop Failed/i);
  assert.equal(traces,0);
  const fresh=await inspect();
  assert.notEqual(fresh,tables);
  writeFileSync(config,base+"\n"+fresh);
  const final=await turn();
  assert.match(final,/PostToolUse Completed/i);
  assert.match(final,/Stop Completed/i);
  assert.ok(traces>0);
  console.log("PASS: legacy baseline, changed bundle failure, refreshed approval and trace delivery");
}finally{server.close();}
