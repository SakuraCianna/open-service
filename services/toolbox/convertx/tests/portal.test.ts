import { describe, test, expect, beforeAll } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createApp } from "../src/index";
import { initializeDatabase } from "../src/db/db";
import { newJob, addUpload, queueJob, ownedJob, jobFiles, cancelJob, resultFile } from "../src/services/jobs";
import { getJobWorkspace, assertSafeFile, safeChild } from "../src/services/workspace";
import { readCoreIdentity } from "../src/services/user";

const app = createApp();
const base = "http://worker/toolbox/convert";
const alice = {id:101,storageDir:"test-alice"};
const bob = {id:202,storageDir:"test-bob"};
const options = {preset:"balanced" as const,resolution:"original" as const,quality:85};
const headers = (user = alice) => ({"x-open-service-user-id":String(user.id),"x-open-service-storage-dir":user.storageDir});
const request = (path:string, user=alice, init:RequestInit={}) => app.handle(new Request(base+path,{...init,headers:{...headers(user),...init.headers}}));
const fixtures="/workspace/fixtures";
async function command(argv:string[]) {
  const proc=Bun.spawn(argv,{stdout:"pipe",stderr:"pipe",env:{...process.env,HOME:fixtures,TMPDIR:fixtures}});
  const [code, stderr]=await Promise.all([proc.exited,new Response(proc.stderr).text()]);
  if(code) throw new Error(`fixture command failed (${code}): ${stderr}`);
}
async function uploadJob(filename:string, user=alice) {
  const job=await newJob(user);
  const form=new FormData();
  form.append("job_id",String(job.id)); form.append("file",Bun.file(join(fixtures,filename)),filename);
  const response=await request("/upload",user,{method:"POST",body:form});
  expect(response.status).toBe(200);
  return {job,file:(await response.json()).files[0]};
}
async function waitJob(id:number,user=alice) {
  const deadline=Date.now()+60000;
  while(Date.now()<deadline) {
    const job=ownedJob(user,id);
    if(!["pending","in progress"].includes(job.status)) return job;
    await Bun.sleep(50);
  }
  throw new Error("job timeout");
}
async function conversion(filename:string,target:string,converter:string,taskOptions=options) {
  const {job}=await uploadJob(filename);
  const response=await request("/convert",alice,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({job_id:String(job.id),convert_to:`${target},${converter}`,preset:taskOptions.preset,resolution:taskOptions.resolution,quality:String(taskOptions.quality)})});
  expect(response.status).toBe(303);
  const completed=await waitJob(job.id);
  const files=jobFiles(job.id);
  if(completed.status!=="completed") throw new Error(JSON.stringify(files.map(f=>({status:f.status,error:f.error}))));
  expect(files.length).toBe(1);
  expect(files[0]!.status).toBe("completed");
  const metadata=await resultFile(alice,job.id,files[0]!.id);
  expect(metadata.size).toBeGreaterThan(0);
  const streamed=await request(`/api/jobs/${job.id}/files/${files[0]!.id}/download`);
  expect(streamed.status).toBe(200);
  expect((await streamed.arrayBuffer()).byteLength).toBe(metadata.size);
  expect(streamed.headers.get("content-disposition")).toContain("filename*=UTF-8''");
  return metadata;
}
beforeAll(async()=>{
  mkdirSync(fixtures,{recursive:true});
  await Bun.write(join(fixtures,"中文文档.md"),"# 中文转换验证\n\n正文：蓝白界面的本地文件转换。\n\n| 项目 | 数量 |\n| --- | --- |\n| 文档 | 2 |\n");
  await command(["pandoc",join(fixtures,"中文文档.md"),"-o",join(fixtures,"中文文档.docx")]);
  await command(["soffice","--headless",`-env:UserInstallation=file://${fixtures}/lo-doc`,"--convert-to","doc","--outdir",fixtures,join(fixtures,"中文文档.docx")]);
  await command(["soffice","--headless",`-env:UserInstallation=file://${fixtures}/lo-pdf`,"--convert-to","pdf","--outdir",fixtures,join(fixtures,"中文文档.docx")]);
  await command(["convert","-size","160x80","gradient:#1967d2-#ffffff",join(fixtures,"图片.png")]);
  await command(["convert",join(fixtures,"图片.png"),join(fixtures,"图片.jpg")]);
  await command(["convert",join(fixtures,"图片.png"),join(fixtures,"图片.webp")]);
  await command(["ffmpeg","-hide_banner","-loglevel","error","-y","-f","lavfi","-i","testsrc2=size=640x360:rate=24","-f","lavfi","-i","sine=frequency=440","-t","2","-c:v","libx264","-threads","2","-c:a","aac",join(fixtures,"视频.mp4")]);
  await command(["ffmpeg","-hide_banner","-loglevel","error","-y","-f","lavfi","-i","sine=frequency=660","-t","1",join(fixtures,"音频.wav")]);
},60000);

describe("portal boundary",()=>{
  test("trusted identity is mandatory on pages, APIs and assets",async()=>{
    for(const path of ["/","/history","/results/1","/generated.css","/script.js","/api/jobs/1"]) expect((await app.handle(new Request(base+path))).status).toBe(401);
    expect((await app.handle(new Request(base+"/healthcheck"))).status).toBe(200);
    expect(readCoreIdentity(new Request(base,{headers:{"x-open-service-user-id":"1e2","x-open-service-storage-dir":"good"}}))).toBeNull();
    expect(readCoreIdentity(new Request(base,{headers:{"x-open-service-user-id":"1","x-open-service-storage-dir":"../bad"}}))).toBeNull();
  });
  test("upstream embedded page has explicit job, local fonts and no second account",async()=>{
    const response=await request("/");
    expect(response.status).toBe(200);
    const html=await response.text();
    expect(html).toContain('name="job_id"');
    expect(html).toContain("/toolbox/convert/fonts.css");
    expect(html).not.toContain("/login");
    expect(html).not.toContain("/account");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect((await request("/login")).status).toBe(404);
  });
  test("same filename is never overwritten and tabs keep different jobs",async()=>{
    const a=await uploadJob("图片.png"); const b=await uploadJob("图片.png");
    const extra=await addUpload(alice,a.job.id,new File(["different"],"图片.png"));
    const files=jobFiles(a.job.id);
    expect(files.length).toBe(2); expect(files[0]!.input_file_name).not.toBe(extra.input_file_name);
    expect(jobFiles(b.job.id).length).toBe(1);
  });
  test("all task actions and artifacts reject another user",async()=>{
    const {job,file}=await uploadJob("图片.png");
    queueJob(alice,job.id,"webp","imagemagick",options); await waitJob(job.id);
    for(const path of [`/results/${job.id}`,`/api/jobs/${job.id}`,`/api/jobs/${job.id}/files/${file.id}`,`/api/jobs/${job.id}/files/${file.id}/download`]) expect((await request(path,bob)).status).toBe(404);
    expect((await request(`/progress/${job.id}`,bob,{method:"POST"})).status).toBe(404);
    expect((await request(`/cancel/${job.id}`,bob,{method:"POST"})).status).toBe(404);
    expect((await request(`/delete/${job.id}`,bob,{method:"POST"})).status).toBe(409);
    const form=new FormData(); form.append("job_id",String(job.id)); form.append("file",new File(["x"],"x.md"));
    expect((await request("/upload",bob,{method:"POST",body:form})).status).toBe(400);
    expect((await request("/convert",bob,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({job_id:String(job.id),convert_to:"webp,imagemagick"})})).status).toBe(400);
    expect(ownedJob(alice,job.id).status).toBe("completed");
  });
  test("paths and links are rejected",async()=>{
    const job=await newJob(alice); const ws=await getJobWorkspace(alice,job.id);
    expect(()=>safeChild(ws.input,"../outside")).toThrow();
    expect(()=>safeChild(ws.output,"/etc/passwd")).toThrow();
    symlinkSync("/etc/passwd",join(ws.input,"linked.md"));
    await expect(assertSafeFile(ws.input,join(ws.input,"linked.md"))).rejects.toThrow();
    await expect(assertSafeFile(ws.input,"/etc/passwd")).rejects.toThrow();
    expect((await request("/api/jobs/%2e%2e/files/1")).status).not.toBe(200);
  });
  test("fresh worker schema has no password table; restart interrupts unfinished tasks",()=>{
    const isolated=new Database(":memory:");
    initializeDatabase(isolated);
    isolated.exec("INSERT INTO jobs(user_id,storage_dir,date_created,status) VALUES(99,'safe','2026-11-13','in progress')");
    isolated.exec("INSERT INTO file_names(job_id,file_name,input_file_name,status) VALUES(1,'x.md','x.md','in progress')");
    initializeDatabase(isolated);
    expect((isolated.query("SELECT status FROM jobs").get() as {status:string}).status).toBe("interrupted");
    expect(isolated.query("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get()).toBeNull();
    isolated.close();
  });
  test("conversion waits for an active upload and metadata never reveals a path",async()=>{
    const job=await newJob(alice);
    const upload=addUpload(alice,job.id,new File([await Bun.file(join(fixtures,"图片.png")).arrayBuffer()],"图片.png"));
    expect(()=>queueJob(alice,job.id,"webp","imagemagick",options)).toThrow();
    await upload;
    expect(()=>queueJob(alice,job.id,"webp","constructor",options)).toThrow("所选格式不支持");
    queueJob(alice,job.id,"webp","imagemagick",options); await waitJob(job.id);
    const file=jobFiles(job.id)[0]!;
    const response=await request(`/api/jobs/${job.id}/files/${file.id}`);
    const meta=await response.json();
    expect(meta.filename).toContain("图片"); expect(meta.size).toBeGreaterThan(0);
    expect(Object.keys(meta).sort()).toEqual(["content_type","file_id","filename","job_id","size"]);
  },60000);
});
describe("real conversions",()=>{
  for(const [filename,target,engine] of [
    ["中文文档.doc","pdf","libreoffice"],["中文文档.docx","pdf","libreoffice"],
    ["中文文档.md","docx","pandoc"],["中文文档.docx","markdown","pandoc"],
    ["中文文档.md","pdf","pandoc"],["中文文档.pdf","markdown","markitDown"],
    ["图片.png","jpeg","imagemagick"],["图片.png","webp","imagemagick"],
    ["图片.jpg","png","imagemagick"],["图片.jpg","webp","imagemagick"],
    ["图片.webp","png","imagemagick"],["图片.webp","jpeg","imagemagick"],
    ["视频.mp4","mp4","ffmpeg"],["音频.wav","mp3","ffmpeg"],
    ["音频.wav","flac","ffmpeg"],["音频.wav","m4a","ffmpeg"],
  ] as const) test(`${filename} → ${target} (${engine})`, async()=>{
    const meta=await conversion(filename,target,engine);
    if(target==="markdown") expect(await Bun.file(meta.path).text()).toContain("中文");
    if(target==="pdf") expect((await Bun.file(meta.path).text()).slice(0,5)).toBe("%PDF-");
  },60000);
  test("invalid document is failed and cannot be downloaded",async()=>{
    const job=await newJob(alice);
    const file=await addUpload(alice,job.id,new File(["not a docx"],"损坏.docx"));
    queueJob(alice,job.id,"pdf","libreoffice",options);
    expect((await waitJob(job.id)).status).toBe("failed");
    expect((await request(`/api/jobs/${job.id}/files/${file.id}/download`)).status).toBe(404);
  },60000);
  test("mixed valid and damaged documents report partial completion",async()=>{
    const {job}=await uploadJob("中文文档.docx");
    await addUpload(alice,job.id,new File(["broken"],"损坏.docx"));
    queueJob(alice,job.id,"pdf","libreoffice",options);
    expect((await waitJob(job.id)).status).toBe("partial");
    expect(jobFiles(job.id).map(file=>file.status)).toEqual(["completed","failed"]);
  },60000);
  test("global queue starts at most two jobs; cancellation stays within each task",async()=>{
    const items=await Promise.all([uploadJob("视频.mp4"),uploadJob("视频.mp4"),uploadJob("视频.mp4")]);
    for(const item of items) queueJob(alice,item.job.id,"mp4","ffmpeg",{preset:"small",resolution:"480",quality:65});
    expect(items.filter(item=>ownedJob(alice,item.job.id).status==="in progress").length).toBe(2);
    expect(ownedJob(alice,items[2]!.job.id).status).toBe("pending");
    cancelJob(alice,items[2]!.job.id); cancelJob(alice,items[0]!.job.id);
    const end=await Promise.all(items.map(item=>waitJob(item.job.id)));
    expect(end[0]!.status).toBe("cancelled"); expect(end[1]!.status).toBe("completed"); expect(end[2]!.status).toBe("cancelled");
  },60000);
});
