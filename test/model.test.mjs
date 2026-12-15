import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import http from 'node:http'
import {once} from 'node:events'
import {modelRequest,isLocalIP,checkModelAddress} from '../server.mjs'

const page=readFileSync(new URL('../weeekly.html',import.meta.url),'utf8')
function client(local=false,transport=fetch){
 const script=page.slice(page.indexOf('const formats='),page.indexOf('function settings()'))
 return runInNewContext(script+'\n;({apiRoute,apiRequest,callModel,answerText,modelNames})',{URL,local,fetch:transport,AbortSignal})
}
const cases=[
 ['chat','/v1/chat/completions','/v1/models',{choices:[{message:{content:'正文'}}]},'authorization'],
 ['responses','/v1/responses','/v1/models',{output:[{type:'reasoning'},{type:'message',content:[{type:'output_text',text:'正文'}]}]},'authorization'],
 ['claude','/v1/messages','/v1/models',{content:[{type:'thinking',thinking:'跳过'},{type:'text',text:'正文'}]},'x-api-key'],
 ['gemini','/v1beta/models/demo:generateContent','/v1beta/models',{candidates:[{content:{parts:[{text:'跳过',thought:true},{text:'正文'}]}}]},'x-goog-api-key'],
 ['ollama','/api/chat','/api/tags',{message:{content:'正文'}}]
]

test('五种格式通过单文件直连和本地转发访问模拟服务，验证请求和正文',async t=>{
 const received=[]
 let payload
 const mock=http.createServer(async(req,res)=>{
  let raw=''
  for await(const part of req)raw+=part
  received.push({url:req.url,method:req.method,headers:req.headers,body:raw?JSON.parse(raw):null})
  res.setHeader('content-type','application/json')
  res.end(JSON.stringify(payload))
 })
 mock.listen(0,'127.0.0.1')
 await once(mock,'listening')
 t.after(()=>mock.close())
 const base='http://127.0.0.1:'+mock.address().port
 async function proxy(url,options){
  assert.equal(url,'/model')
  const {status,text}=await modelRequest(JSON.parse(options.body))
  return new Response(text,{status})
 }
 for(const [provider,endpoint,listPath,answer,auth] of cases){
  for(const local of [false,true]){
   const {callModel}=client(local,local?proxy:fetch)
   const cfg={provider,url:base,model:'demo',key:auth?'demo-only':''}
   payload=provider==='ollama'?{models:[{name:'demo'}]}:provider==='gemini'?
    {models:[{name:'models/embed',supportedGenerationMethods:['embedContent']},{name:'models/demo',supportedGenerationMethods:['generateContent']}]}:
    {data:[{id:'demo'},{id:'demo'}]}
   assert.deepEqual([...await callModel(cfg)],['demo'])
   const list=received.at(-1)
   assert.equal(list.method,'GET')
   assert.equal(list.url,listPath)
   payload=answer
   assert.equal(await callModel(cfg,'本周'), '正文')
   const {url,method,body,headers}=received.at(-1)
   assert.equal(url,endpoint)
   assert.equal(method,'POST')
   if(auth){
    const value=auth==='authorization'?'Bearer demo-only':'demo-only'
    assert.equal(headers[auth],value)
    assert.equal(list.headers[auth],value)
   }else assert.equal(headers.authorization,undefined)
   if(provider==='gemini')assert.equal(body.contents[0].parts[0].text,'本周')
   else if(provider==='responses')assert.equal(body.input,'本周')
   else assert.equal(body.messages[0].content,'本周')
   if(provider==='claude'){
    assert.ok(body.max_tokens)
    assert.equal(headers['anthropic-version'],'2023-06-01')
   }
   if(provider==='ollama')assert.equal(body.stream,false)
  }
 }
 assert.equal(received.length,20)
 payload={models:[{name:'local'}]}
 const names=await client(true,proxy).callModel({provider:'ollama',url:base.replace('127.0.0.1','localhost')})
 assert.deepEqual([...names],['local'])
})

test('完整路径、反向代理前缀、查询参数和模型列表均不重复拼接',()=>{
 const {apiRoute}=client()
 for(const [provider,path,list] of cases){
  const root='https://example.invalid/gateway'
  const cfg={provider,url:root+path+'/?api-version=demo',model:'demo'}
  assert.equal(apiRoute(cfg).url,root+path+'?api-version=demo')
  assert.equal(apiRoute(cfg,true).url,root+list+'?api-version=demo')
 }
 assert.equal(apiRoute({provider:'ollama',url:'http://localhost:11434/api',model:'small'}).url,'http://localhost:11434/api/chat')
 assert.equal(apiRoute({provider:'gemini',url:'https://example.invalid/v1beta/models/demo:generateContent'}).model,'demo')
 assert.throws(()=>apiRoute({provider:'chat',url:'https://example.invalid/v1/responses',model:'demo'}),/不匹配/)
})

test('Claude 网关基础地址、版本路径、完整地址均只拼接一次 /v1',()=>{
 const origin='http://203.0.113.8:8081',prefix=origin+'/gw/proxy/example'
 for(const local of [true,false]){
  const {apiRoute}=client(local)
  for(const suffix of ['','/','/v1','/v1/','/v1/messages','/v1/models']){
   const cfg={url:prefix+suffix,provider:'claude',model:'demo',httpOrigin:origin}
   assert.equal(apiRoute(cfg).url,prefix+'/v1/messages')
   assert.equal(apiRoute(cfg,true).url,prefix+'/v1/models')
  }
  assert.equal(apiRoute({url:prefix+'/messages',provider:'claude',model:'demo',httpOrigin:origin}).url,prefix+'/messages')
 }
})

test('非标准私网 HTTP 需要显式确认，换主机或端口后前后端均不再沿用',async()=>{
 const origin='http://203.0.113.9:8081',url=origin+'/v1/messages'
 const cfg={provider:'claude',url,model:'demo'}
 const {apiRoute}=client(true)
 for(const httpOrigin of [undefined,'http://203.0.113.8:8081',origin+'0','https://203.0.113.9:8081']){
  assert.throws(()=>apiRoute({...cfg,httpOrigin}),/HTTPS/)
  assert.throws(()=>checkModelAddress(url,httpOrigin),/HTTPS/)
 }
 assert.equal(checkModelAddress(url,origin).href,url)
 let request
 await client(true,async(_,opts)=>{
  request=JSON.parse(opts.body)
  return new Response('{"content":[{"type":"text","text":"ok"}]}')
 }).callModel({...cfg,httpOrigin:origin},'测试')
 assert.equal(request.httpOrigin,origin)
 assert.equal(request.url,url)
})

test('HTTP 覆盖本机和内网，公网 IP 拒绝，域名交给本地服务解析',async()=>{
 const direct=client(),local=client(true)
 for(const ip of ['127.0.0.1','10.2.3.4','192.168.1.20','172.16.0.1','172.31.255.254','::1','fd11::2']){
  const url='http://'+(ip.includes(':')?'['+ip+']':ip)+':8000/v1'
  assert.equal(direct.apiRoute({url,model:'test'}).url,url+'/chat/completions')
  assert.equal(isLocalIP(ip),true)
 }
 for(const ip of ['172.15.1.1','172.32.0.1','203.0.113.1']){
  assert.equal(isLocalIP(ip),false)
  const url='http://'+ip+'/v1/models'
  assert.throws(()=>direct.apiRoute({url},true),/HTTPS/)
  await assert.rejects(modelRequest({url,method:'GET'}),/HTTPS/)
 }
 const cfg={url:'http://model.intranet:8080/v1',model:'demo'}
 assert.throws(()=>direct.apiRoute(cfg),/本地服务版/)
 assert.equal(local.apiRoute(cfg).url,cfg.url+'/chat/completions')
 assert.throws(()=>local.apiRoute({...cfg,url:'https://example.invalid/v1?key=example'}),/密钥/)
})

test('提供认证、地址、模型、超时和非 JSON 提示，不回显服务端请求内容',async()=>{
 const cfg={url:'https://example.invalid/v1',provider:'chat',model:'demo'}
 for(const [status,payload,expected] of [
  [401,'unauthorized',/认证/],[404,{error:{code:'model_not_found'}},/模型/],
  [404,'not found',/地址/],[504,'',/超时/],[200,'<html>',/JSON/],[429,{},/额度/]
 ]){
  const api=client(false,async()=>new Response(typeof payload==='string'?payload:JSON.stringify(payload),{status}))
  await assert.rejects(api.callModel(cfg,'测试'),expected)
 }
})

test('未知或空列表可回退手动输入，未配置密钥不添加认证头',async()=>{
 const {callModel,apiRequest}=client(false,async()=>new Response('{"data":[]}'))
 for(const [provider] of cases){
  const cfg={url:'https://example.invalid',provider,model:'demo'}
  await assert.rejects(callModel(cfg),/手动输入/)
  const {headers}=apiRequest(cfg,'试用')
  assert.equal(headers.Authorization||headers['x-goog-api-key']||headers['x-api-key'],undefined)
 }
})
