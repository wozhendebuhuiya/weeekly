import http from 'node:http'
import {execFile,execFileSync,spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {promisify} from 'node:util'
import {readFileSync} from 'node:fs'
import {isAbsolute,dirname,normalize} from 'node:path'
const host='127.0.0.1:43871'
const run=promisify(execFile)
async function pick(kind){
 const file=kind==='file'
 let command,args
 if(process.platform==='win32'){
  const script=`
  $ErrorActionPreference='Stop'
  [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
  Add-Type -AssemblyName System.Windows.Forms
  [System.Windows.Forms.Application]::EnableVisualStyles()
  $owner=New-Object System.Windows.Forms.Form
  $owner.ShowInTaskbar=$false
  $owner.TopMost=$true
  $owner.Opacity=0
  $owner.Show()
  ${file?`$dialog=New-Object System.Windows.Forms.OpenFileDialog
  $dialog.Title='选择 Git 仓库内的任意文件'`:`$dialog=New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description='选择 Git 仓库文件夹'
  $dialog.ShowNewFolderButton=$false`}
  try{
    if($dialog.ShowDialog($owner) -eq 'OK'){
      [Console]::Write($dialog.${file?'FileName':'SelectedPath'})
    }
  }finally{$dialog.Dispose();$owner.Dispose()}`
  command='powershell.exe'
  args=['-NoProfile','-STA','-Command',script]
 }else if(process.platform==='darwin'){
  command='osascript'
  args=['-e','POSIX path of (choose '+(file?'file':'folder')+')']
 }else{
  command='zenity'
  args=['--file-selection',...(file?[]:['--directory'])]
 }
 let result
 try{result=await run(command,args,{windowsHide:true,timeout:120000,encoding:'utf8'})}
 catch(e){
  if((command==='zenity'&&e.code===1&&!e.stderr)||(command==='osascript'&&e.stderr?.includes('-128')))return {}
  throw Error('无法打开系统选择窗口或已超时，请重试或手动填写路径')
 }
 const selected=result.stdout.trimEnd()
 return selected?scan({path:file?dirname(selected):selected}):{}
}
// 按本地日历日筛选提交时间，避免遇到日期倒序的提交时过早停止遍历。
function midnight(day){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(day))throw Error('请选择有效日期')
 const [y,m,d]=day.split('-').map(Number)
 const date=new Date(y,m-1,d)
 if(date.getFullYear()!==y||date.getMonth()!==m-1||date.getDate()!==d)throw Error('请选择有效日期')
 return date
}
async function matchingCommits(path,selected,authors,from,to){
 const start=midnight(from),end=midnight(to)
 if(end<start)throw Error('结束日期不能早于开始日期')
 end.setDate(end.getDate()+1)
 const lower=start.getTime()/1000,upper=end.getTime()/1000
 const wanted=new Set(authors.map(a=>a.trim().toLowerCase()))
 const proc=spawn('git',['--no-pager','log','--no-merges','--format=%ct%x09%H%x09%an%x09%ae%x09%s',...selected,'--'],
  {cwd:path,windowsHide:true,timeout:60000,stdio:['ignore','pipe','pipe']})
 let error=''
 proc.stderr.setEncoding('utf8')
 proc.stderr.on('data',chunk=>{if(error.length<500)error+=chunk})
 const done=new Promise(resolve=>{
  proc.once('error',e=>{error=e.message;resolve(false)})
  proc.once('close',code=>resolve(code===0))
 })
 const matches=[]
 const lines=createInterface({input:proc.stdout,crlfDelay:Infinity})
 try{
  for await(const line of lines){
   const ts=Number(line.slice(0,line.indexOf('\t')))
   if(!Number.isFinite(ts)||ts<lower||ts>=upper)continue
   const [,id,name,mail,...msg]=line.split('\t')
   if(!mail||(!wanted.has(name.toLowerCase())&&!wanted.has(mail.toLowerCase())))continue
   matches.push({id,title:msg.join(' ')})
  }
  if(!await done)throw Error(proc.killed?'Git 扫描超时，请减少所选分支':error.trim().slice(0,220)||'读取 Git 提交失败')
  return matches
 }finally{
  lines.close()
  if(proc.exitCode===null&&!proc.killed)proc.kill()
 }
}
async function scan({path,branches,authors,from,to,deep,ignore}){
 if(!isAbsolute(path)||/^[/\\]{2}/.test(path))throw Error('请填写本机仓库绝对路径')
 const git=(...args)=>execFileSync('git',['--no-pager','-c','core.quotePath=false',...args],{cwd:path,encoding:'utf8',timeout:12000,maxBuffer:12000000,windowsHide:true,stdio:['ignore','pipe','pipe']}).trim()
 try{path=normalize(git('rev-parse','--show-toplevel'))}
 catch(e){throw Error(e.code==='ENOENT'?'找不到 Git 或文件夹，请检查安装和路径':'无法识别仓库，请选择 Git 工作区或其中的文件')}
 const refs=git('for-each-ref','--format=%(refname)','refs/heads','refs/remotes').split('\n').filter(x=>x&&!x.endsWith('/HEAD'))
 let email=''
 try{email=git('config','user.email')}catch{}
 if(!from)return {refs,email,path}
 if(!authors.length)throw Error('请指定作者邮箱或姓名')
 const selected=branches.length?branches:refs
 if(!selected.length||selected.some(x=>!refs.includes(x)))throw Error('分支不存在，请重新配置')
 const commits=await matchingCommits(path,selected,authors,from,to)
 const items=[]
 const excludes=['.env*','*.pem','*.p12','*.key','*lock.json','*lock.yaml','yarn.lock','node_modules/**','dist/**','*.min.*','*.map','*.lock',...ignore].map(x=>':(exclude,icase)'+x)
 for(const {id,title} of commits){
 let change=git('show','--no-textconv','--no-ext-diff','--format=',...(deep?['--unified=1']:['--stat']),id,'--','.',...excludes)
 if(!change)continue
 if(items.length>=120)throw Error('单仓库超过 120 条提交，请缩短日期范围')
 if(change.length>3500)change=change.slice(0,3500)+'\n…变更已截断'
 items.push({id,title,change})
 }
 return items
}
http.createServer(async(req,res)=>{
 try{
 if(req.headers.host!==host)throw Error('无效地址')
 res.setHeader('Cache-Control','no-store')
 if(req.url==='/'&&req.method==='GET'){
 res.setHeader('Content-Type','text/html;charset=utf-8')
 return res.end(readFileSync(new URL('./weeekly.html',import.meta.url),'utf8').replace('const local=false','const local=true'))
 }
 if(req.method!=='POST'||req.headers.origin!=='http://'+host||req.headers['content-type']!=='application/json')throw Error('请使用本地页面')
 let s='';req.setEncoding('utf8')
 for await(const str of req){s+=str;if(s.length>2000000)throw Error('内容过长')}
 let data=JSON.parse(s)
 res.setHeader('Content-Type','application/json')
 if(req.url==='/pick')return res.end(JSON.stringify(await pick(data.kind)))
 if(req.url==='/git')return res.end(JSON.stringify(await scan(data)))
 if(req.url!=='/ai')throw Error('路径不正确')
 let {url,key,body}=data
 let r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...(key?{Authorization:'Bearer '+key}:{})},body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(120000)})
 res.statusCode=r.status;res.end(await r.text())
 }catch(e){res.statusCode=400;res.end(JSON.stringify({error:{message:e.stderr?.toString().slice(0,220)||e.message}}))}
}).listen(43871,'127.0.0.1',()=>console.log('weeekly http://'+host))
