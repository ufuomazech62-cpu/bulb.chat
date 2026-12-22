(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,57354,e=>{"use strict";var t=e.i(67015),r=e.i(69152);let o=`precision mediump float;
uniform vec2 r;uniform float t;uniform float px;uniform vec2 focus;uniform float gain;uniform vec3 ink;uniform float planet;
float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float n(vec2 p){vec2 i=floor(p),f=fract(p),u=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),u.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),u.x),u.y);}
float fbm(vec2 p){float v=0.,a=.5;for(int i=0;i<5;i++){v+=a*n(p);p*=2.03;a*=.5;}return v;}
float b2(vec2 a){a=floor(a);return fract(a.x/2.+a.y*a.y*.75);}
float b4(vec2 a){return b2(.5*a)*.25+b2(a);}
float b8(vec2 a){return b4(.5*a)*.25+b2(a);}
void main(){
  vec2 cell=floor(gl_FragCoord.xy/px);
  vec2 uv=cell*px/r.y;
  float v;float a;
  if(planet>.5){
    float R=max(r.x/r.y*.62,1.05);
    vec2 c=vec2(r.x/r.y*.5,focus.y-R);
    vec2 q=(uv-c)/R;float d=length(q);
    if(d>1.){
      v=exp(-(d-1.)*R*16.)*.8;a=v;
    }else{
      float z=sqrt(1.-d*d);
      vec3 nrm=vec3(q,z);
      float lit=clamp(dot(nrm,normalize(vec3(-.35,.75,.55))),0.,1.);
      vec2 s=q/(z+.35)*1.6+vec2(t*.025,0.);
      float cl=fbm(s*1.3+vec2(0.,fbm(s+t*.01)*1.4));
      float rim=pow(1.-z,2.5);
      v=lit*(.2+.8*cl)+rim*.5;
      a=.35+.65*smoothstep(0.,.6,lit+rim);
    }
    v*=gain;
  }else{
    vec2 q=vec2(fbm(uv*1.4+vec2(0.,t*.035)),fbm(uv*1.4+vec2(5.2,-t*.03)));
    v=fbm(uv*2.1+2.4*q+vec2(t*.02,-t*.05));
    vec2 c=(cell*px)/r-focus;c.x*=r.x/r.y*.75;
    float glow=smoothstep(1.05,0.,length(c));
    v=v*(.2+1.25*glow);
    v=pow(clamp(v,0.,1.5),1.7)*gain;
    a=.55+.45*glow;
  }
  float dd=step(b8(cell),v);
  vec3 col=mix(ink,vec3(1.,.78,.55),smoothstep(1.05,1.6,v));
  a*=dd;
  gl_FragColor=vec4(col*a,a);
}`;e.s(["DitherBackground",0,function({className:e="",focus:a=[.5,0],gain:i=1.15,cell:n=3,planet:c=!1}){let l=(0,r.useRef)(null);return(0,r.useEffect)(()=>{let e=l.current,t=e?.getContext("webgl",{premultipliedAlpha:!0,antialias:!1,alpha:!0});if(!e||!t)return;let r=(e,r)=>{let o=t.createShader(e);return t.shaderSource(o,r),t.compileShader(o),o},f=t.createProgram();if(t.attachShader(f,r(t.VERTEX_SHADER,"attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}")),t.attachShader(f,r(t.FRAGMENT_SHADER,o)),t.linkProgram(f),!t.getProgramParameter(f,t.LINK_STATUS))return;t.useProgram(f),t.bindBuffer(t.ARRAY_BUFFER,t.createBuffer()),t.bufferData(t.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),t.STATIC_DRAW);let m=t.getAttribLocation(f,"p");t.enableVertexAttribArray(m),t.vertexAttribPointer(m,2,t.FLOAT,!1,0,0);let[v,u,s]=[t.getUniformLocation(f,"r"),t.getUniformLocation(f,"t"),t.getUniformLocation(f,"px")];t.uniform2f(t.getUniformLocation(f,"focus"),a[0],a[1]),t.uniform1f(t.getUniformLocation(f,"gain"),i),t.uniform1f(t.getUniformLocation(f,"planet"),+!!c),t.uniform3f(t.getUniformLocation(f,"ink"),1,.478,.122);let d=Math.min(window.devicePixelRatio||1,2),h=()=>{e.width=Math.max(1,Math.round(e.clientWidth*d)),e.height=Math.max(1,Math.round(e.clientHeight*d)),t.viewport(0,0,e.width,e.height),t.uniform2f(v,e.width,e.height),t.uniform1f(s,Math.round(n*d))},p=matchMedia("(prefers-reduced-motion: reduce)").matches,g=0,b=!0,x=performance.now(),A=e=>{t.uniform1f(u,p?14:14+(e-x)/1e3),t.drawArrays(t.TRIANGLES,0,3)},R=e=>{A(e),g=!b||document.hidden||p?0:requestAnimationFrame(R)},w=()=>{g||(g=requestAnimationFrame(R))},y=new ResizeObserver(()=>{h(),A(performance.now())});y.observe(e);let L=new IntersectionObserver(([e])=>{(b=!!e?.isIntersecting)&&w()});L.observe(e);let F=()=>{document.hidden||w()};return document.addEventListener("visibilitychange",F),h(),w(),()=>{cancelAnimationFrame(g),y.disconnect(),L.disconnect(),document.removeEventListener("visibilitychange",F)}},[a[0],a[1],i,n,c]),(0,t.jsx)("canvas",{ref:l,"aria-hidden":!0,className:`pointer-events-none block ${e}`})}])}]);