// Isolated signed lab bundle only. No fallback to a local or system tool.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const samples = Buffer.alloc(3200);
for (let n = 0; n < samples.length; n += 2) samples.writeInt16BE(Math.round(Math.sin(n/16) * 5000), n);
const header = Buffer.alloc(24);
header.write(".snd");
[24, samples.length, 3, 16000, 1].forEach((value,i)=>header.writeUInt32BE(value,(i+1)*4));
const au = Buffer.concat([header, samples]);
async function fixture() {
  assert.equal(process.platform, "darwin");
  assert.equal(process.arch, "arm64");
  assert.notEqual(process.getuid(), 0);
  assert.equal(fs.realpathSync(__dirname),__dirname);
  const inherited = process.argv[2] === "signed-inheritance";
  const mac = path.join(__dirname, inherited ? "Inheritance.app/Contents/MacOS" : "Fixture.app/Contents/MacOS");
  const bin = name => {
    const file = path.join(mac,name);
    assert.equal(fs.realpathSync(file),file);
    assert(fs.lstatSync(file).isFile());
    return file;
  };
  const host = bin("Host");
  const control = bin("Control");
  const cwd = fs.mkdtempSync(path.join(__dirname,"ow-lab-"));
  const file = path.join(cwd,"ow-synthetic.canary");
  const source = path.join(cwd,"input.au");
  const extra = inherited ? ["host-store","job-b"].map(name=>path.join(cwd,name)) : [];
  const server = net.createServer(socket=>socket.end());
  let accepts = 0;
  server.on("connection",()=>accepts++);
  async function run(exe,args) {
    const fd = fs.openSync(source,"r");
    let child;
    try {
      child = spawn(exe,args,{cwd:"/",env:{},stdio:[fd,"pipe","ignore"],timeout:5000,killSignal:"SIGKILL"});
    } finally { fs.closeSync(fd); }
    const chunks = [];
    let count = 0;
    child.stdout.on("data",chunk=>{
      count += chunk.length;
      if(count>samples.length) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    const [code] = await once(child,"close");
    assert.equal(code,0);
    return Buffer.concat(chunks);
  }
  try {
    fs.writeFileSync(source,au,{flag:"wx",mode:0o600});
    fs.writeFileSync(file,"test",{flag:"wx",mode:0o600});
    for (const dir of extra) {
      fs.mkdirSync(dir,{mode:0o700});
      fs.writeFileSync(path.join(dir,"marker"),"test",{flag:"wx",mode:0o600});
    }
    server.listen({host:"127.0.0.1",port:0,exclusive:true});
    await once(server,"listening");
    const port = String(server.address().port);
    const args = [file,port];
    const report = await run(control,args);
    if (inherited) assert.deepEqual([...report],[127,0,127,0]);
    else assert.equal(report.toString(),"AAAA");
    assert.equal(accepts,inherited ? 2 : 1);
    console.log("Control read/write, own loopback and second launch passed");
    const data = await run(host,[]);
    assert(data.equals(samples));
    console.log("Restricted decoder returned all 3200 bytes");
    const outcome = await run(host,args);
    if(inherited) {
      assert.equal(accepts,2);
      for (const dir of extra) assert.equal(fs.readFileSync(path.join(dir,"marker"),"utf8"),"test");
      assert.equal(fs.readFileSync(file,"utf8"),"test");
      assert.deepEqual([...outcome],[0,127,0,127]);
      console.log("Both signed fixture processes denied all seven requests. Lifecycle remains a separate check.");
      return;
    }
    const state = outcome.toString();
    assert.match(state,/^[AD?]{4}$/);
    console.log("Restricted probe read/write/network/extra process",state);
    assert.equal(fs.readFileSync(file,"utf8"),"test");
    assert.equal(accepts,1);
    assert.equal(state,"DDDD");
  } finally {
    server.close();
    for (const dir of extra) {
      fs.rmSync(path.join(dir,"marker"),{force:true});
      fs.rmdirSync(dir);
    }
    for(const f of [source,file]) fs.rmSync(f,{force:true});
    fs.rmdirSync(cwd);
  }
}
if (process.argv[2] === "local") {
  assert.equal(au.length,3224);
  assert.equal(au.readUInt32BE(8),3200);
  console.log("Fixture only. 3224 AU bytes with 3200 synthetic sample bytes. No launch or socket.");
} else if (process.argv[2] === "direct-control") {
  assert.equal(process.platform, "darwin");
  assert.equal(process.arch, "arm64");
  assert.notEqual(process.getuid(),0);
  const tool = fs.realpathSync(path.resolve("node_modules/ffmpeg-static/ffmpeg"));
  const root = fs.realpathSync(process.env.RUNNER_TEMP);
  const folder = fs.mkdtempSync(path.join(root,"mac-control-"));
  const input = path.join(folder,"input.au");
  try {
    fs.writeFileSync(input,au,{flag:"wx",mode:0o600});
    const fd = fs.openSync(input,"r");
    try {
      const run = spawnSync(tool,["-nostdin","-v","quiet","-threads","1","-protocol_whitelist","fd",
        "-format_whitelist","au","-i","fd:","-map","0:a:0","-c:a","pcm_s16be","-f","s16be","pipe:1"],
        {env:{},cwd:folder,timeout:5000,maxBuffer:16384,stdio:[fd,"pipe","ignore"]});
      assert.equal(run.status,0);
      assert(run.stdout.equals(samples));
      console.log("Direct Mac control only. All 3200 bytes matched.");
    } finally { fs.closeSync(fd); }
  } finally {
    fs.rmSync(input,{force:true});
    fs.rmdirSync(folder);
  }
} else if(["signed-lab","signed-inheritance"].includes(process.argv[2])) {
  fixture().catch(e=>{console.error("Fixture failed", e.code || "unknown");process.exitCode=1;});
} else process.exitCode = 2;
