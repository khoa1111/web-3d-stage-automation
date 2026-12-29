// Dev-only adapter. The caller must first authorize access to this specific asset.
import {parseRange} from './range.mjs'
export async function respondAsset(request,bucket,key,allowed=false){
 const unavailable=()=>new Response(null,{status:404,headers:{'Cache-Control':'private, no-store'}})
 if(allowed!==true)return unavailable()
 if(!['GET','HEAD'].includes(request.method))return new Response(null,{status:405,headers:{Allow:'GET, HEAD'}})
 const meta=await bucket.head(key)
 if(!meta)return unavailable()
 const headers=new Headers()
 meta.writeHttpMetadata(headers)
 headers.set('ETag',meta.httpEtag)
 headers.set('Accept-Ranges','bytes')
 headers.set('Cache-Control','private, no-store')
 const head=request.method==='HEAD'
 const ifRange=request.headers.get('If-Range')
 const range=head || (ifRange && ifRange!==meta.httpEtag)?null:parseRange(request.headers.get('Range'),meta.size)
 if(range===false){
  headers.set('Content-Range','bytes */'+meta.size)
  headers.set('Content-Length','0')
  return new Response(null,{status:416,headers})
 }
 headers.set('Content-Length',String(range?range.length:meta.size))
 if(head)return new Response(null,{headers})
 const opts={onlyIf:{etagMatches:meta.etag}}
 if(range)opts.range=range
 const obj=await bucket.get(key,opts)
 if(!obj)return unavailable()
 if(!obj.body)return new Response(null,{status:412,headers:{'Cache-Control':'private, no-store'}})
 if(range)headers.set('Content-Range','bytes '+range.offset+'-'+(range.offset+range.length-1)+'/'+meta.size)
 return new Response(obj.body,{status:range?206:200,headers})
}
