// 仅在新建临时目录测试资源宏和存档清理函数。不运行产品安装器或操作注册表。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

assert.equal(process.platform, 'win32');
const source = resolve('build/windows/installer');
const dir = mkdtempSync(join(tmpdir(), 'qa-installer-'));
const path = join(dir, 'build/windows/installer');
mkdirSync(path, { recursive:true });
copyFileSync(join(source, 'manifest.go'), join(path, 'manifest.go'));
const script = readFileSync(join(source, 'project.nsi'), 'utf8');
const body = script.match(/Function un\.RemoveSaves[\s\S]*?FunctionEnd/)[0].replace('un.RemoveSaves','RemoveSaves');
const files = ['templates/text.html','build/bin/ocr/qa.txt','data/arcaea-catalog.json','data/arcaea-backgrounds.json','data/jackets/256/qa.jpg','data/backgrounds/960/qa.jpg'];
const app = join(path,'fixture');
function put(file, value) {
  mkdirSync(resolve(file,'..'), {recursive:true});
  writeFileSync(file,value);
}
for (const file of files) put(join(dir,file), 'fixture');
execFileSync('go',['run','manifest.go','files.nsh'],{cwd:path});
const saves = join(app,'b50_data');
const id = '20261217_123456_789';
const valid = [id, id+'_1'];
const other = ['other.json',id+'_2.json',id+'_3.json','note.txt'];
for (const name of valid) put(join(saves,name+'.json'),JSON.stringify({format:'arcaea-best-video/project-v1',id:name,state:{text:'测试'.repeat(1500)}}));
for (const name of other) put(join(saves,name),name.endsWith('2.json') ? '{' : 'unrelated');
put(join(app,'templates/user.txt'),'keep');
put(join(app,'other.bin'),'keep');
for (const mode of ['copy','clean']) {
  // 固定在测试程序旁的 fixture，忽略外部安装路径参数。
  const nsi = [
   'Unicode true','RequestExecutionLevel user','SilentInstall silent',
   'OutFile "'+mode+'.exe"', '!include LogicLib.nsh','!include files.nsh',
   body,'Section','StrCpy $INSTDIR "$EXEDIR\\fixture"',
   mode==='copy' ? '!insertmacro InstallResources' : 'Call RemoveSaves\n!insertmacro UninstallResources',
   'SectionEnd'
  ].join('\n');
  put(join(path,'test.nsi'),'\uFEFF'+nsi);
  execFileSync(process.argv[2]||'makensis.exe',['/V2','test.nsi'],{cwd:path,stdio:'inherit'});
  const run=()=>execFileSync(join(path,mode+'.exe'),[],{cwd:path,timeout:20000});
  run();
  if(mode==='copy')run();
  for(const name of valid)assert.equal(existsSync(join(saves,name+'.json')),mode==='copy',name);
  for(const name of other)assert.equal(readFileSync(join(saves,name),'utf8'),name.endsWith('2.json')?'{':'unrelated');
  for(const file of files)assert.equal(existsSync(join(app,file.replace('build/bin/',''))),mode==='copy',file);
  for(const file of ['templates/user.txt','other.bin'])assert.equal(readFileSync(join(app,file),'utf8'),'keep');
  console.log(mode,'PASS',valid,other);
}
