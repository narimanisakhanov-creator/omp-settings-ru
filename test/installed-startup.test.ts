import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeOwnedTemp, withOwnedTemp } from "../scripts/owned-temp";
import type { InstalledSmokeReceipt } from "../scripts/installed-smoke";
import { updaterTestExecutable } from "../scripts/ci/prepare-host";
const executable=updaterTestExecutable(process.env,()=>process.platform==="win32"?join(process.env.LOCALAPPDATA??"","omp","omp.exe"):Bun.which("omp"));
const versionProbe=Bun.spawnSync([executable,"--version"],{stdout:"pipe",stderr:"pipe",timeout:30000});
const hostVersion=/^(?:omp(?: v|\/))?(\d+\.\d+\.\d+)\s*$/.exec(versionProbe.stdout.toString().trim())?.[1];
if(versionProbe.exitCode!==0||!hostVersion)throw new Error("installed-startup-host-unverifiable");
if(process.env.OMP_UPDATER_HOST_VERSION&&process.env.OMP_UPDATER_HOST_VERSION!==hostVersion)throw new Error("installed-startup-host-version-mismatch");
// Allow the version probe (30s), worker (180s) and Windows file release (25s) to finish.
const wrapperTimeout=250_000;
function isolatedStartup(binary:string) {
 return withOwnedTemp("omps-", root => {
  const wrapper=resolve(import.meta.dir,"fixtures","env-file-smoke-wrapper.ts");
  const result=Bun.spawnSync([process.execPath,"--no-env-file",wrapper,binary,process.cwd(),`omp-settings-ru-proof-startup-${process.pid}`],{
   cwd:root,env:{PATH:process.env.PATH,SYSTEMROOT:process.env.SYSTEMROOT,WINDIR:process.env.WINDIR,COMSPEC:process.env.COMSPEC,PATHEXT:process.env.PATHEXT,TMP:root,TEMP:root,TMPDIR:root,HOME:root,USERPROFILE:root},stdout:"pipe",stderr:"pipe",timeout:wrapperTimeout,
  });
  const stderr = result.stderr.toString().replaceAll(root, "[owned-root]").slice(-5000);
  if (readdirSync(root).some(name => name.startsWith("omp-settings-ru-smoke-"))) {
   throw new Error(`disposable smoke home leaked; exit=${result.exitCode}: ${stderr}`);
  }
  if (result.exitCode !== 0) throw new Error(stderr.trim());
  return JSON.parse(result.stdout.toString()) as InstalledSmokeReceipt;
 });
}
test("a rejected host version leaves no disposable smoke home",async()=>{
 await expect(isolatedStartup(process.execPath)).rejects.toThrow(/^installed-host-unavailable$/);
},wrapperTimeout+30_000);
test("removing an owned home leaves the linked plugin intact",async()=>{
 const root=mkdtempSync(join(tmpdir(),"ompl-"));
 try {
  const home=join(root,"home"), plugin=join(root,"plugin");
  mkdirSync(home);mkdirSync(plugin);
  writeFileSync(join(plugin,"marker"),"keep");
  symlinkSync(plugin,join(home,"linked-plugin"),process.platform==="win32"?"junction":"dir");
  await removeOwnedTemp(home);
  expect(existsSync(home)).toBe(false);
  expect(readFileSync(join(plugin,"marker"),"utf8")).toBe("keep");
 } finally { await removeOwnedTemp(root); }
});
test.if(process.platform === "win32")("cleanup waits for a child to release a mapped native addon", async () => {
  const root = mkdtempSync(join(tmpdir(), "ompm-"));
  const addon = join(root, "held.node");
  try {
    copyFileSync(Bun.resolveSync(`@oh-my-pi/pi-natives-win32-${process.arch}`, import.meta.dir), addon);
    // The mapping must be live before deletion starts. Only the child loads this copy.
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
      require(process.argv[1]);
      console.log("mapped");
      await new Response(Bun.stdin.stream()).text();
      // Real OS mapping: simulated time cannot keep a DLL loaded in another process.
      await Bun.sleep(350);
    `, addon], { stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    try {
      const ready = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(ready.value).trim()).toBe("mapped");
      child.stdin.end();
      await removeOwnedTemp(root);
      expect(existsSync(root)).toBe(false);
      expect(await child.exited).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  } finally { await removeOwnedTemp(root); }
}, 35_000);
test("startup-only driver observes real settings and removes its disposable home",async()=>{
 const receipt = await isolatedStartup(executable);
 expect(receipt.hostVersion).toBe(hostVersion);
 expect(receipt.observations.map(observation=>observation.kind)).toEqual(["startup","settings-panel"]);
 expect(receipt.observations.find(observation=>observation.kind==="startup")?.output).toContain("no-model");
 expect(receipt.startupPassed).toBe(true);
 expect(receipt.installedPanel).toBe(false);
},wrapperTimeout+30_000);
/**
 * Bun re-reads .env from the child cwd even when the parent passes an explicit
 * env allowlist. This drives the real runInstalledSmoke from a disposable cwd
 * whose only .env entry is a non-secret sentinel: the production worker must
 * start with --no-env-file, otherwise the startup/panel smoke sees the sentinel
 * and the outer isolation check rejects it.
 */
test("installed smoke keeps its env allowlist when cwd has a .env file",async()=>{
 await withOwnedTemp("omp-smoke-env-file-", root => {
  const home=join(root,"home");
  const profile=`omp-settings-ru-proof-envfile-${hostVersion.replaceAll(".","")}-${process.pid}-${Date.now()}`;
  const wrapper=resolve(import.meta.dir,"fixtures","env-file-smoke-wrapper.ts");
  mkdirSync(home,{recursive:true});
  writeFileSync(join(root,".env"),"OMP_SMOKE_PRIVATE_SENTINEL=dotenv-only\n");
  writeFileSync(join(home,"caller-receipt"),"keep");
  const environment:Record<string,string>={};
  for(const key of ["PATH","PATHEXT","SYSTEMROOT","WINDIR","COMSPEC","TEMP","TMP","TMPDIR"]){const value=process.env[key];if(value)environment[key]=value;}
  environment.HOME=home;
  environment.USERPROFILE=home;
  const result=Bun.spawnSync([process.execPath,"--no-env-file",wrapper,executable,process.cwd(),profile,home],{cwd:root,env:environment,stdout:"pipe",stderr:"pipe",timeout:wrapperTimeout});
  const stderr=result.stderr.toString().replaceAll(root,"[owned-root]");
  if(result.exitCode!==0)throw new Error("env-file-smoke-failed:"+stderr.slice(-2000));
  expect(readFileSync(join(home,"caller-receipt"),"utf8")).toBe("keep");
  const receipt=JSON.parse(result.stdout.toString());
  expect(receipt.hostVersion).toBe(hostVersion);
  expect(receipt.observations.map((observation:{kind:string})=>observation.kind)).toEqual(["startup","settings-panel"]);
  expect(receipt.observations.find((observation:{kind:string;output:string})=>observation.kind==="startup")?.output).toContain("no-model");
  expect(receipt.startupPassed).toBe(true);
  expect(receipt.installedPanel).toBe(false);
  expect(receipt.isolation.ambientCredentialInherited).toBe(false);
 });
},wrapperTimeout+30_000);

// Removing the native-child IMDS guard must fail this real worker startup even
// on non-EC2 hosts: the owned endpoint advertises ambient AWS availability.
test("native worker ignores ambient EC2 metadata availability without contacting IMDS",()=>withOwnedTemp("omp-smoke-aws-metadata-", async root=>{
 const requests:string[]=[];
 const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(request){
  requests.push(`${request.method} ${new URL(request.url).pathname}`);
  return new Response("No metadata in this owned fixture",{status:404});
 }});
 let child:Bun.Subprocess<"ignore","pipe","pipe">|undefined;
 try {
  const home=join(root,"home");
  const profile=`omp-settings-ru-proof-imds-${hostVersion.replaceAll(".","")}-${process.pid}-${Date.now()}`;
  mkdirSync(home,{recursive:true});
  const environment:Record<string,string>={};
  for(const key of ["PATH","PATHEXT","SYSTEMROOT","WINDIR","COMSPEC","TEMP","TMP","TMPDIR"]){const value=process.env[key];if(value)environment[key]=value;}
  Object.assign(environment,{
   HOME:home,USERPROFILE:home,TERM:"xterm-256color",COLORTERM:"truecolor",
   AWS_EC2_METADATA_SERVICE_ENDPOINT:`http://127.0.0.1:${server.port}`,
   AWS_EC2_METADATA_DISABLED:"false",
  });
  // Async spawn keeps the owned 404 metadata server responsive throughout the
  // actual native CLI + PTY path; no provider or native runtime is substituted.
  child=Bun.spawn([process.execPath,"--no-env-file",resolve(import.meta.dir,"../scripts/smoke-installed-worker.ts"),executable,profile,process.cwd(),home,"--startup-only"],{cwd:root,env:environment,stdout:"pipe",stderr:"pipe",timeout:150000});
  const [exitCode,stdout,stderr]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
  if(exitCode!==0)throw new Error("ambient-imds-smoke-failed:"+stderr.replaceAll(root,"[owned-root]").slice(-4000));
  const receipt=JSON.parse(stdout);
  expect(receipt.observations.map((observation:{kind:string})=>observation.kind)).toEqual(["startup","settings-panel"]);
  expect(receipt.observations.find((observation:{kind:string;output:string})=>observation.kind==="startup")?.output).toContain("no-model");
  expect(receipt.observations.find((observation:{kind:string;output:string})=>observation.kind==="settings-panel")?.output).toMatch(/Dark Theme|Тёмная тема/);
  expect(receipt.startupPassed).toBe(true);
  expect(receipt.installedPanel).toBe(false);
  expect(receipt.isolation).toEqual({ambientCredentialInherited:false,homeIsolated:true,providerRoundTrip:false});
  expect(requests).toEqual([]);
 } finally {
  if(child){child.kill();await child.exited;}
  await server.stop(true);
 }
}),180000);
