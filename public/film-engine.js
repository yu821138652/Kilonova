(function (root) {
  'use strict';
  const DURATION = 9;
  const TAU = 2 * Math.PI;
  const COLORS = Object.freeze({
    cyan: '#2EE8FF', violet: '#8B6BFF', gold: '#FFD078', amber: '#FF8748',
    paper: '#dbe7ec', steel: '#9cabb5', dark: '#26343d', blue: '#78a9ff',
  });
  const acts = ['inspiral', 'chirp', 'kilonova', 'rebirth'];
  const cuts = [0, .4, .54, .78, 1];
  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
  function smooth(a, b, x) {
    const u = clamp((x - a) / (b - a));
    return u * u * (3 - 2 * u);
  }
  function frameState(time, duration = DURATION) {
    if (!(duration > 0)) duration = DURATION;
    const t = Number.isFinite(+time) ? +time % duration : 0;
    const seconds = t < 0 ? (t + duration) % duration : t || 0;
    const phase = seconds / duration;
    // 7.02 / 9 rounds just below .78 in binary floating point.
    const i = cuts.findLastIndex(start => start < 1 && phase + Number.EPSILON >= start);
    const act = acts[i];
    return { seconds, phase, mode: act, act, progress: clamp((phase - cuts[i]) / (cuts[i + 1] - cuts[i])) };
  }

  // r ~ (1-u^2)^(2/3), so integrating r^(-3/2) gives atanh(u).
  // Switch epoch only inside the single-remnant interval, with both arms extinguished.
  function orbit(p) {
    const t = p < .68 ? p : p - 1;
    const u = clamp(t * 1.81, -.98, .98);
    const binary = 1 - smooth(.522, .541, p) + smooth(.78, .94, p);
    const angle = 1.02 + 5.55 * Math.atanh(u);
    const radius = .77 * (1 - u * u) ** (2 / 3) * binary;
    const push = smooth(.29, .54, p) * (1 - smooth(.55, .84, p));
    const flash = smooth(.533, .541, p) * (1 - smooth(.541, .635, p)) ** 3;
    const eject = smooth(.536, .554, p) * (1 - smooth(.763, .962, p));
    return { angle, radius, binary, push, flash, eject };
  }

  const header = `#version 300 es
precision highp float;
precision highp sampler3D;
const float PI = 3.14159265, TAU = 6.28318531;
const vec3 ice = vec3(.033,.81,1.);
const vec3 uviolet = vec3(.26,.146,1.);
uniform vec2 size, pointer, origin;
uniform float phase, pulse, zoom, flash, eject, binary;
uniform vec2 orbit, previousOrbit;
uniform float previousBinary;
uniform sampler3D field;
mat2 rotate(float t) { float c=cos(t), s=sin(t); return mat2(c,s,-s,c); }
float sq(float v) { return v*v; }
float bell(float v) { return exp(-v*v); }
float hash(vec2 p) {
  vec3 q=fract(p.xyx*vec3(.1031,.1030,.0973));
  q+=dot(q,q.yzx+33.33);
  return fract((q.x+q.y)*q.z);
}
float noise3(vec3 p) { return textureLod(field,p/64.,0.).r; }
float fbm(vec3 p) {
  float f=0.;
  float w=.52;
  for(int i=0;i<5;i++){
    f+=w*noise3(p);
    p=p.yzx*2.13+7.1;
    w*=.49;
  }
  return f;
}
vec3 drift() { return vec3(cos(TAU*phase),sin(TAU*phase),0.); }
float camera() { return 4.6-1.12*zoom; }
float focal() { return 4.05*min(1.,size.x/size.y*1.12); }
float pitch() { return .52+.19*pointer.y+.053*sin(phase*TAU); }
float yaw() { return .28*pointer.x; }
const float roll=-.384;
vec2 center() {
  float shake=flash*.008;
  return vec2(.08*smoothstep(1.,1.7,size.x/size.y),-.092)
       +shake*vec2(sin(phase*1023.),cos(phase*798.));
}
vec3 project(vec3 world) {
  vec2 q=rotate(yaw())*world.xy;
  vec2 yz=rotate(-pitch())*vec2(world.z, q.y);
  float depth=max(.35,camera()+yz.y);
  return vec3(rotate(roll)*vec2(q.x,yz.x)*focal()/depth,depth);
}
vec2 plane(vec2 screen,float z) {
  vec2 s=rotate(-roll)*screen/focal();
  float y=(s.y*(camera()-sin(pitch())*z)-cos(pitch())*z)/max(.05,sin(pitch())-s.y*cos(pitch()));
  return rotate(-yaw())*vec2(s.x*(camera()+cos(pitch())*y-sin(pitch())*z),y);
}
float resonance(float d) {
  return pulse*bell((d-.04-1.65*(1.-pulse))/.083);
}
float age() { return max(0.,phase-.54); }
float front() { return 8.*age(); }
vec3 heat(float t) {
  vec3 hot=mix(vec3(1.,.92,.81),vec3(1.,.63,.187),smoothstep(0.,.057,t));
  hot=mix(hot,vec3(1.,.243,.065),smoothstep(.057,.167,t));
  return mix(hot,vec3(.083,.48,1.),smoothstep(.175,.32,t));
}
vec3 beam(vec3 color,float approach) {
  float d=.97/(1.-.23*approach);
  return color*vec3(1.-.16*approach,1.,1.+.19*approach)*d*d*d;
}
vec4 packLight(vec3 c) {
#ifdef PACKED
  return vec4(log2(1.+max(c,vec3(0.))*128.)/13.,1.);
#else
  return vec4(c,1.);
#endif
}
vec3 light(sampler2D tex,vec2 uv) {
  vec3 c=texture(tex,uv).rgb;
#ifdef PACKED
  return (exp2(c*13.)-1.)/128.;
#else
  return c;
#endif
}
`;
  const fullscreen = `
out vec2 uv;
void main() {
  uv=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  gl_Position=vec4(2.*uv-1.,0.,1.);
}`;
  const fragment = `
in vec2 uv;
out vec4 color;
uniform sampler2D source, detail;
vec2 screen() { return (uv-.5)*2.*size/size.y-center(); }
`;

  const scene = fragment + `
float stars(vec2 p,float n) {
  vec2 cell=floor(p*n);
  float b=hash(cell);
  vec2 d=fract(p*n)-.16-.68*vec2(hash(cell+72.1),hash(cell-13.8));
  return step(.81,b)*pow(b,27.)*bell(length(d)*560./n);
}
vec2 deflect(vec2 d,float mass) { return mass*d/(dot(d,d)+.009); }
vec3 deepSpace(vec2 q) {
  vec3 p=vec3(rotate(-.28)*q*2.5,4.)+drift()*.14;
  float cloud=fbm(p+2.2*fbm(1.58*p));
  float dust=pow(cloud,4.)*bell((p.y+.65*sin(p.x))/2.3);
  vec3 tint=mix(vec3(.042,.28,.47),vec3(.24,.103,.5),smoothstep(-1.,1.,q.x));
  float spark=stars(q,31.)*.45+stars(q+3.1,66.)*.095;
  return vec3(.0016,.003,.007)+tint*(.004+.37*dust)+spark*vec3(.72,.86,1.);
}
float grid(vec2 p,vec2 star) {
  vec2 xy=plane(p,-.17);
  float r=length(xy);
  float wells=inversesqrt(.18+dot(xy-star,xy-star))+inversesqrt(.18+dot(xy+star,xy+star));
  float quad=cos(2.*atan(xy.y,xy.x)-age()*54.);
  float wave=bell((r-front()*1.65)/.45)*eject;
  xy=plane(p,-.17-.066*wells+.078*quad*wave*sin(19.*r-age()*253.));
  vec2 g=rotate(.16+.04*sin(TAU*phase))*xy*4.;
  vec2 fw=max(fwidth(g),vec2(.001));
  vec2 lines=1.-smoothstep(vec2(0.),fw*.88,abs(fract(g-.5)-.5));
  return max(lines.x,lines.y)*bell(r*.34)*smoothstep(.08,.6,r)
       *(1.-smoothstep(.12,.5,max(fw.x,fw.y)))*(.6+wave*2.);
}
// Integrate emissivity along the ray through a warped equatorial layer.
vec3 plasma(vec2 p) {
  vec3 sum=vec3(0.);
  vec2 base=plane(p,0.);
  if(length(base)>3.4) return sum;
  float jitter=hash(gl_FragCoord.xy);
  for(int k=0;k<7;k++) {
    float z=(float(k)+jitter-3.5)*.037;
    vec2 xy=plane(p,z);
    float r=length(xy);
    float a=atan(xy.y,xy.x);
    vec2 dir=vec2(cos(a),sin(a));
    vec3 tex=vec3(xy*5.6,z*9.)+drift()*1.5;
    float n=fbm(tex+noise3(tex*2.)*1.3);
    float warp=(n-.5);
    float layer=bell((z-.064*warp)/.061);
    float delta=r-orbit.x;
    float theta=a-orbit.y+delta*(3.6+zoom*2.)+warp*.72;
    float lane=sin(theta)*r;
    float width=.04+.115*abs(delta)+.025*r;
    float band=bell(lane/width);
    float inner=zoom*(1.-smoothstep(.06,.34,delta));
    float eddy=noise3(tex*3.7+warp*2.)-.5;
    float braid=lane-.085*warp+inner*(.046*eddy+.021*sin(r*32.+warp*9.+z*37.));
    float thread=bell(braid/(.009+.018*abs(delta)+.014*inner));
    float strands=.28+.72*sq(sin(131.*braid+warp*12.+inner*eddy*7.));
    float bridge=bell(delta/(.74+.22*zoom))*binary;
    vec3 tint=mix(uviolet,ice,smoothstep(-.36,.36,cos(theta)));
    tint=mix(tint,tint*vec3(.78,.74,1.3),inner);
    vec3 stream=beam(tint,-cos(a+yaw()))*(.26*band+thread*(.58+inner*.31))*strands*bridge;
    vec2 local=rotate(-orbit.y)*xy;
    float spine=local.y+.26*local.x*sin(PI*r/max(.01,orbit.x));
    float braidNoise=spine+.032*warp+.014*eddy;
    float fibers=.28+.72*sq(sin(braidNoise*224.+warp*16.+z*51.));
    float neck=bell(braidNoise/.047)*bell(r/max(.01,orbit.x));
    stream+=mix(uviolet,ice,smoothstep(-.13,.13,local.x))*neck*fibers*.65*zoom*binary;
    float rings=bell((r-.96-.08*warp)/.36);
    float arc=bell(sin(r*18.+warp*4.+a*2.-phase*TAU)/.26);
    vec3 halo=mix(ice,uviolet,.5+.5*dir.x)*rings*(.019+.039*arc);
    float shell=r-front()*1.25+.30*warp+.048*eddy;
    float cloud=bell(shell/(.082+.58*age()));
    float cracks=smoothstep(.38,.61,n+.12*eddy);
    float filament=bell(sin(44.*shell+warp*6.+eddy*1.4)/.36);
    vec3 copper=vec3(.585,.084,.013);
    vec3 molten=mix(copper,heat(age()+warp*.09),.23+.77*cracks);
    float density=(.082+.48*arc+.52*filament)*(.12+.88*cracks);
    vec3 gas=molten*eject*(cloud*density+.043*bell(r/1.4));
    float embers=smoothstep(.715,.78,phase)*(1.-smoothstep(.86,.94,phase));
    vec3 ash=mix(vec3(1.,.259,.037),vec3(.055,.21,.94),smoothstep(.85,.924,phase));
    float rim=bell((r-1.49+.18*warp+.13*sin(2.*a-phase*TAU))/.22);
    gas+=ash*embers*rim*(.083+.36*arc)*cracks;
    sum+=(stream*(1.+zoom*2.)+halo+gas)*layer*pow(n*1.96,4.)*.32;
  }
  return sum*(1.-smoothstep(2.28,3.38,length(base)));
}
vec3 core(vec2 d,vec3 tint,float scale,float strength) {
  float r=length(d)/scale;
  float n=noise3(vec3(d*82.,sin(phase*TAU)));
  float photosphere=1.-smoothstep(.65,1.02,r+.13*n);
  float corona=1.15/(.25+sq(r))*.85*bell(r/6.);
  float ring=bell((r-1.41-.12*n)/.065)+.48*bell((r-1.66)/.026);
  float glint=bell(d.y/.0024)*bell(d.x/.218);
  return strength*(tint*(corona*(1.7+n)+ring*(.45+zoom)+glint*.8)
         +vec3(1.,.985,.96)*photosphere*4.);
}
vec3 explosion(vec2 p) {
  vec2 q=rotate(-roll)*p;
  float h=abs(q.y), r=length(p);
  float n=fbm(vec3(q.x*56.,q.y*9.,age()*13.));
  float x=q.x+.056*h*(n-.5);
  float jet=bell(x/(.009+.041*h))+.23*bell(x/(.034+.14*h));
  jet*=bell(h/(.07+age()*15.))*bell(h/.93)*pow(n*2.,3.)*(1.-smoothstep(.062,.23,age()));
  float polar=atan(q.y,q.x);
  float boundary=r-front()*(1.+.057*cos(2.*polar-23.*age()));
  float wave=bell(boundary/.008)+.17*bell(boundary/.057);
  float skin=bell((boundary+.18*(n-.5))/(.052+.42*age()));
  float fissure=fbm(vec3(q*14.,age()*6.)+n*2.);
  float vein=bell(sin(57.*boundary+11.*fissure)/.42);
  vec3 skinTint=mix(vec3(1.,.259,.037),heat(age()),smoothstep(.38,.67,fissure));
  return eject*(heat(age())*(.115*wave+.32*jet)+vec3(.39,.65,1.)*jet*.58
        +skinTint*skin*(.05+.24*vein)*sq(2.*fissure));
}
void main() {
  vec2 p=screen();
  vec2 hit=p+center()-origin;
  float kick=resonance(length(hit));
  p-=kick*.049*normalize(hit+1e-6);
  float r=length(p);
  vec2 star=orbit.x*vec2(cos(orbit.y),sin(orbit.y));
  vec3 A=project(vec3(star,0.)), B=project(vec3(-star,0.));
  vec2 da=p-A.xy, db=p-B.xy;
  vec2 ray=p-deflect(da,.014)-deflect(db,.014)-deflect(p,.006+.045*zoom);
  vec3 c=deepSpace(ray+pointer*.025);
  c+=grid(mix(p,ray,.17),star)*vec3(.012,.031,.052);
  c+=plasma(p);
  float approach=-cos(orbit.y+yaw());
  c+=core(da,beam(ice,approach),.065*focal()/A.z,binary);
  c+=core(db,beam(uviolet,-approach),.065*focal()/B.z,binary);
  float ring=bell((length(ray)-.035)/.009);
  c+=mix(uviolet,ice,smoothstep(-.17,.17,dot(p,A.xy)))*ring*.082*zoom;
  c+=core(p,heat(age()),.047+.087*flash,(1.-binary)*(1.-smoothstep(.774,.833,phase))*(.49+4.*flash));
  c+=explosion(p)+heat(age())*flash*2.8*bell(r/.47);
  c+=kick*(vec3(.12,.32,.52)+.9*c);
  color=packLight(c);
}`;

  const particles = `
out vec2 coord;
out vec3 emission;
out float blur;
// Curl of a vector potential with three independent noise channels.
vec3 curl(vec3 p) {
  const vec3 e=vec3(.34,0.,0.);
  vec3 dx=textureLod(field,(p+e.xyy)/64.,0.).rgb-textureLod(field,(p-e.xyy)/64.,0.).rgb;
  vec3 dy=textureLod(field,(p+e.yxy)/64.,0.).rgb-textureLod(field,(p-e.yxy)/64.,0.).rgb;
  vec3 dz=textureLod(field,(p+e.yyx)/64.,0.).rgb-textureLod(field,(p-e.yyx)/64.,0.).rgb;
  return vec3(dy.z-dz.y,dz.x-dx.z,dx.y-dy.x);
}
vec3 path(vec4 seed,vec2 o,float t,float arms,float returnAt,out float approach,out vec2 tangent) {
  float signArm=step(.5,seed.x);
  float u=fract(2.*seed.x);
  float r=o.x+1.72*u*u-.135;
  float a=o.y+PI*signArm-(r-o.x)*(3.6+zoom*2.)+(seed.y-.5)*(.22+.56*u);
  float h=(seed.z-.5)*(.12+.36*u);
  // Keep the forming arms on their own spirals instead of crossing the disk.
  r+=.86*pow(1.-arms,3.);
  vec3 arm=vec3(r*cos(a),r*sin(a),h);
  float track=(seed.w<.28 ? 1. : 2.);
  float b=TAU*(seed.y+track*t);
  float orbitR=.66+seed.x*1.05+.13*sin(3.*b+seed.z);
  vec3 disk=vec3(orbitR*cos(b),orbitR*sin(b),h*1.6);
  vec3 pos=seed.w<.47 ? arm : disk;
  approach=seed.w<.47 ? -cos(a) : -cos(b);
  float dt=max(0.,t-.54);
  float speed=2.1+seed.z*12.;
  float phi=TAU*seed.x+dt*.83;
  vec3 radial=vec3(cos(phi),sin(phi),(seed.y-.5)*.84);
  if(seed.w<.068) radial=vec3(.093*cos(phi),.093*sin(phi),sign(seed.y-.5)*1.32);
  vec3 burst=(.025+dt*speed)*radial;
  // Each cohort changes trajectory only while invisible.
  float expansion=t<returnAt ? smoothstep(.532,.553,t) : 0.;
  pos=mix(pos,burst,expansion);
  if(seed.w>.84) {
    float d=1.+2.3*u;
    pos=vec3(d*cos(b),d*sin(b),(seed.z-.5)*3.9);
  }
  vec3 ahead=vec3(rotate(.018)*pos.xy,pos.z);
  tangent=project(ahead).xy-project(pos).xy;
  vec3 flow=curl(pos*2.+vec3(cos(TAU*t),sin(TAU*t),0.)*1.84);
  pos+=flow*(.078+.18*u*u+.1*expansion);
  vec3 screenPos=project(pos);
  vec2 v=screenPos.xy+center();
  vec2 pull=pointer*size/size.y-v;
  vec2 hit=v-origin;
  screenPos.xy+=pull*.018*length(pointer)/(.048+dot(pull,pull))
               +resonance(length(hit))*(.093*normalize(hit+1e-6)+flow.xy*.16);
  return screenPos;
}
void main() {
  float id=float(gl_InstanceID);
  vec4 s=vec4(hash(vec2(id,2.)),hash(vec2(id,13.)),hash(vec2(id,23.)),hash(vec2(id,39.)));
  float approach,oldApproach;
  vec2 tangent,unused;
  float returnAt=.704+.106*hash(vec2(id,51.));
  vec3 p=path(s,orbit,phase,binary,returnAt,approach,tangent);
  vec3 old=path(s,previousOrbit,phase-.0018,previousBinary,returnAt,oldApproach,unused);
  float fading=1.-smoothstep(returnAt-.074,returnAt,phase);
  float forming=smoothstep(returnAt+.002,returnAt+.094,phase);
  float visibility=s.w>.84 ? 1. : fading+forming;
  float settle=smoothstep(.64,.70,phase)*(1.-smoothstep(.90,.988,phase));
  vec2 speed=mix(p.xy-old.xy,tangent,settle)*size.y*.5;
  float stretch=min(29.,length(speed)*(.29+eject*fading*.91));
  vec2 axis=normalize(speed+vec2(.00001,0.));
  float scale=max(.6,size.y/720.);
  float coc=abs(p.z-camera());
  float radius=(.84+1.54*pow(s.z,7.))*scale;
  blur=smoothstep(.82,2.74,coc);
  float width=radius+blur*scale*(2.+6.*s.y);
  float len=width+stretch;
  coord=vec2((gl_VertexID&1)*2-1,(gl_VertexID>>1)*2-1);
  vec2 quad=mat2(axis,vec2(-axis.y,axis.x))*(coord*vec2(len,width));
  gl_Position=vec4(((p.xy+center())*size.y+2.*quad)/size,0.,1.);
  vec3 tint=mix(ice,uviolet,step(.5,s.x));
  if(s.w>.47) tint=mix(ice,uviolet,.5+.5*sin(TAU*(s.y+phase)));
  tint=beam(mix(tint,heat(age()+.099*s.x),eject*fading*step(.18,s.w)),approach);
  float power=.21+3.6*pow(hash(vec2(id,71.)),7.);
  float energy=sq(radius)/(width*len);
  float spark=1.+3.25*eject*fading+2.*resonance(length(p.xy+center()-origin));
  emission=mix(tint,vec3(1.),.13)*visibility*energy*power*spark*(.76+.24*sin(s.z*91.+TAU*phase*4.));
}`;
  const dust = `
in vec2 coord;
in vec3 emission;
in float blur;
out vec4 color;
void main() {
  float d=dot(coord,coord);
  float kernel=mix(exp(-5.6*d),.32*(1.-smoothstep(.33,.8,d)),blur);
#ifdef PACKED
  color=vec4(emission*kernel*.25,1.);
#else
  color=vec4(emission*kernel,1.);
#endif
}`;

  const sampleScene = fragment + `
uniform sampler2D sparks;
vec3 hdr(vec2 q) {
  vec3 c=light(source,q);
#ifdef PACKED
  c+=texture(sparks,q).rgb*4.;
#endif
  return c;
}
`;
  const threshold = sampleScene + `
void main() {
  vec3 c=hdr(uv);
  float peak=max(c.r,max(c.g,c.b));
  color=packLight(c*smoothstep(.12,.86,peak));
}`;
  const kawase = fragment + `
uniform bool up;
void main() {
  vec2 d=.5/vec2(textureSize(source,0));
  vec3 c=vec3(0.);
  if(up) {
    for(int j=-1;j<=1;j+=2) {
      vec2 o=d*float(j);
      c+=light(source,uv+vec2(o.x*2.,0.))+light(source,uv+vec2(0.,o.y*2.));
      c+=2.*(light(source,uv+o)+light(source,uv+vec2(o.x,-o.y)));
    }
    c=c*(.83/12.)+light(detail,uv);
  } else {
    c=4.*light(source,uv)+light(source,uv+d)+light(source,uv-d)
      +light(source,uv+vec2(d.x,-d.y))+light(source,uv+vec2(-d.x,d.y));
    c*=.125;
  }
  color=packLight(c);
}`;
  const flare = fragment + `
void main() {
  vec3 sum=vec3(0.);
  for(int k=-12;k<=12;k++){
    float x=float(k)/12.;
    sum+=light(source,uv+vec2(.21*x,0.))*exp(-abs(x)*3.);
  }
  vec2 q=screen();
  float strength=flash+.41*eject*(1.-smoothstep(.04,.19,age()));
  float line=bell(q.y/.0041)*bell(q.x/1.08);
  float veil=bell(q.y/.038)*bell(q.x/1.22);
  vec3 fringe=mix(vec3(1.,.52,.19),vec3(.09,.61,1.),smoothstep(.22,.95,abs(q.x)));
  color=packLight(strength*(sum*.049+vec3(1.,.82,.57)*line*1.75+fringe*veil*.29));
}`;
  const finish = sampleScene + `
uniform sampler2D streak;
uniform bool hud;
vec3 aces(vec3 c) {
  return clamp((c*(2.51*c+.03))/(c*(2.43*c+.59)+.14),0.,1.);
}
float hair(float d) {
  return 1.-smoothstep(0.,max(fwidth(d),.00001),abs(d));
}
float telemetry(vec2 q) {
  float r=length(q);
  float a=atan(q.y,q.x);
  float tick=fract(a*48./PI+.5)-.5;
  float span=.014+.021*step(.999,cos(24.*a));
  float radius=.81*min(1.,size.x/size.y);
  float mask=smoothstep(.35,.72,abs(cos(a+.38)));
  float ticks=hair(tick)*step(abs(r-radius),span)*mask;
  float arcs=(hair(r-radius+.048)+hair(r-radius-.049)*.65)*mask;
  vec2 edge=min(uv,1.-uv)*size-.038*min(size.x,size.y);
  float marks=hair(min(edge.x,edge.y))*step(max(edge.x,edge.y),16.);
  vec2 w=(uv-vec2(.5,.074))*vec2(2.,1.);
  float x=w.x*2.9;
  float t=phase+.12*x;
  float dist=fract(t-.54+.5)-.5;
  float amp=.0025+.024*bell(dist/.048)+.006*bell(dist/.11);
  float signal=amp*sin(TAU*(4.*x+3.*atan(dist*25.)+phase*3.))*bell(x/.7);
  float trace=hair(w.y-signal)*(1.-smoothstep(.88,1.,abs(x)));
  return .16*ticks+.085*arcs+.2*marks+.22*trace;
}
void main() {
  vec2 q=screen();
  float r=length(q);
  vec2 offset=q*(.00055*r+.003*eject*bell((r-front())/.094));
  vec3 c=vec3(hdr(uv+offset).r,hdr(uv).g,hdr(uv-offset).b);
  c+=.34*light(detail,uv)+light(streak,uv);
  c*=1.-.52*smoothstep(.2,1.38,length(uv*2.-1.));
  c=pow(aces(c*.91),vec3(1./2.2));
  if(hud) c+=telemetry(q)*vec3(.61,.81,1.);
  vec2 pixel=gl_FragCoord.xy+drift().xy*23.;
  float grain=fract(52.982*fract(dot(pixel,vec2(.06711056,.00583715))));
  color=vec4(c+(grain-.5)/255.,1.);
}`;



  function gpu(gl) {
    const packed = !gl.getExtension('EXT_color_buffer_float');
    let vao, volume;
    const programs = [];
    const targets = [];
    function initNoise() {
      volume = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_3D, volume);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      const noise = new Uint8Array(64 ** 3 * 3);
      let seed = 917;
      for (let i = 0; i < noise.length; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        noise[i] = seed >>> 24;
      }
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, 64, 64, 64, 0, gl.RGB, gl.UNSIGNED_BYTE, noise);
    }

    function program(fs, vs = fullscreen) {
      const id = gl.createProgram();
      programs.push(id);
      for (const [type, body] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
        const shader = gl.createShader(type);
        const preamble = packed ? header.replace('precision highp float;', '#define PACKED\nprecision highp float;') : header;
        try {
          gl.shaderSource(shader, preamble + body);
          gl.compileShader(shader);
          if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
          gl.attachShader(id, shader);
        } finally {
          gl.deleteShader(shader);
        }
      }
      gl.linkProgram(id);
      if (!gl.getProgramParameter(id, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(id));
      const uniforms = {};
      for (let i = 0; i < gl.getProgramParameter(id, gl.ACTIVE_UNIFORMS); i++) {
        const { name } = gl.getActiveUniform(id, i);
        uniforms[name] = gl.getUniformLocation(id, name);
      }
      return { id, uniforms };
    }
    function target(w, h) {
      const texture = gl.createTexture(), fbo = gl.createFramebuffer();
      const item = { texture, fbo, w, h };
      targets.push(item);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, packed ? gl.RGBA8 : gl.RGBA16F, w, h);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw Error('Incomplete film framebuffer');
      return item;
    }
    function freeTargets() {
      for (const { texture, fbo } of targets) {
        gl.deleteFramebuffer(fbo);
        gl.deleteTexture(texture);
      }
      targets.length = 0;
    }
    function destroy() {
      freeTargets();
      gl.useProgram(null);
      programs.forEach(id => gl.deleteProgram(id));
      gl.deleteVertexArray(vao);
      gl.deleteTexture(volume);
    }
    let sky, points, bright, blur, stripe, composite;
    try {
      vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      initNoise();
      sky = program(scene);
      points = program(dust, particles);
      bright = program(threshold);
      blur = program(kawase);
      stripe = program(flare);
      composite = program(finish);
    } catch (err) {
      destroy();
      throw err;
    }
    let image, sparks, bloom, down, up, streak;
    function resize(w, h) {
      freeTargets();
      image = target(w, h);
      sparks = packed ? target(w, h) : null;
      bloom = target(w, h);
      down = [];
      up = [];
      for (let i = 0; i < 4; i++) {
        if (i) up.push(target(w, h));
        w = Math.max(1, w >> 1);
        h = Math.max(1, h >> 1);
        down.push(target(w, h));
      }
      streak = target(down[0].w, down[0].h);
    }

    function draw(w, h, frame, state) {
      if (image?.w !== w || image.h !== h) resize(w, h);
      const p = frame.phase, o = orbit(p), prev = orbit(p - .0018);
      const { pointer, origin, pulse, hudVisible } = state;
      const values = {
        size: [w, h], pointer: [pointer.x, -pointer.y], origin: [origin.x*w/h, -origin.y],
        phase: p, pulse, zoom: o.push, flash: o.flash, binary: o.binary, eject: o.eject,
        orbit: [o.radius, o.angle], previousOrbit: [prev.radius, prev.angle], previousBinary: prev.binary,
      };
      function pass(shader, dest, inputs = {}, ascending = false) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, dest?.fbo ?? null);
        gl.viewport(0, 0, dest?.w ?? w, dest?.h ?? h);
        gl.useProgram(shader.id);
        let slot = 1;
        for (const [name, loc] of Object.entries(shader.uniforms)) {
          const v = values[name];
          if (Array.isArray(v)) gl.uniform2fv(loc, v);
          else if (v !== undefined) gl.uniform1f(loc, v);
          else if (name === 'field') gl.uniform1i(loc, 0);
          else if (name === 'hud') gl.uniform1i(loc, hudVisible);
          else if (name === 'up') gl.uniform1i(loc, ascending);
          else {
            gl.activeTexture(gl.TEXTURE0 + slot);
            gl.bindTexture(gl.TEXTURE_2D, inputs[name]?.texture ?? null);
            gl.uniform1i(loc, slot++);
          }
        }
        if (shader === points) {
          if (packed) gl.clear(gl.COLOR_BUFFER_BIT);
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.ONE, gl.ONE);
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 30000);
          gl.disable(gl.BLEND);
        } else gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      pass(sky, image);
      // Log-encoded radiance cannot be blended additively. Resolve the linear
      // particle layer only when reading the packed scene.
      pass(points, sparks ?? image);
      pass(bright, bloom, { source: image, sparks });
      let source = bloom;
      for (const level of down) {
        pass(blur, level, { source });
        source = level;
      }
      for (let i = up.length - 1; i >= 0; i--) {
        pass(blur, up[i], { source, detail: down[i] }, true);
        source = up[i];
      }
      pass(stripe, streak, { source: down[1] });
      pass(composite, null, { source: image, sparks, detail: source, streak });
    }
    return { draw, destroy, format: packed ? 'RGBA8' : 'RGBA16F' };
  }


  function renderFrame(ctx, width, height, time, options = {}) {
    const frame = frameState(time, options.duration);
    if (!ctx || !width || !height) return frame;
    const p = frame.phase, o = orbit(p), pointer = options.pointer || { x: 0, y: 0 };
    const scale = Math.min(width, height) * (.44 + .12 * o.push);
    const hot = p < .59 ? COLORS.gold : p < .76 ? COLORS.amber : COLORS.blue;
    function glow(x, y, r, color, alpha) {
      const gradient = ctx.createRadialGradient(x, y, 0, x, y, r);
      gradient.addColorStop(0, color);
      gradient.addColorStop(.26, color + '40');
      gradient.addColorStop(1, color + '00');
      ctx.globalAlpha = alpha;
      ctx.fillStyle = gradient;
      ctx.fillRect(x-r, y-r, r*2, r*2);
    }
    function ring(radius, alpha, color) {
      ctx.strokeStyle = color;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.ellipse(0, 0, radius, radius*.49, 0, 0, TAU);
      ctx.stroke();
    }
    ctx.save();
    ctx.fillStyle = '#030612';
    ctx.fillRect(0, 0, width, height);
    ctx.translate(width*.53, height*.55);
    ctx.rotate(.384);
    ctx.scale(scale, scale);
    ctx.lineWidth = .9 / scale;
    ctx.globalCompositeOperation = 'lighter';
    glow(0, 0, 1.86, COLORS.blue, .24);
    glow(0, 0, 1.2, hot, o.flash);
    for (let i = 1; i < 17; i++) ring(i*.17, .09, COLORS.steel);
    const a = o.angle + pointer.x*.24;
    const tilt = .49 - pointer.y*.16;
    for (let side = 0; side < 2; side++) {
      const tint = side ? COLORS.violet : COLORS.cyan;
      for (let j = 0; j < 24; j++) {
        ctx.beginPath();
        for (let k = 0; k <= 100; k++) {
          const r = 1.84*k/100;
          const bend = .037*Math.sin(17*r+j+TAU*p) + (j-12)*.009;
          const theta = a + side*Math.PI - (r-o.radius)*(3.6+o.push) + bend;
          ctx.lineTo(r*Math.cos(theta), tilt*r*Math.sin(theta));
        }
        ctx.strokeStyle = tint;
        ctx.globalAlpha = .069*o.binary;
        ctx.lineWidth = (j%4 ? 1 : 5) / scale;
        ctx.stroke();
      }
    }
    for (let i = 1; i <= 3200; i++) {
      const u = i*.618034 % 1, v = i*.754878 % 1, w = i*.56984 % 1;
      const cloud = i % 3 === 0;
      const burst = o.eject * (p - .54) * 9 * u;
      const r = cloud ? .17+3.4*u : o.radius+1.42*u*u+burst+.085*(w-.5);
      const theta = cloud ? TAU*(v+p) : a+Math.PI*(i%2)-u*u*5.6+.48*v;
      const x = r*Math.cos(theta), y = r*Math.sin(theta)*(cloud ? 1 : tilt)+.14*(v-.5);
      const size = (.65+1.64*w*w)/scale;
      ctx.fillStyle = i%2 ? COLORS.cyan : COLORS.violet;
      if (o.eject > v) ctx.fillStyle = hot;
      ctx.globalAlpha = (.12+.81*v*v)*(cloud ? .55 : o.binary+o.eject*(1-o.binary));
      ctx.beginPath();
      ctx.ellipse(x, y, size*(1+o.eject*4), size*.61, theta, 0, TAU);
      ctx.fill();
    }
    ctx.lineWidth = 1 / scale;
    for (const side of [-1,1]) {
      const x = side*o.radius*Math.cos(a), y = side*tilt*o.radius*Math.sin(a);
      const tint = side > 0 ? COLORS.cyan : COLORS.violet;
      glow(x, y, .54, tint, o.binary*.78);
      glow(x, y, .19, tint, o.binary);
      glow(x, y, .09, '#ffffff', o.binary);
      for (let j = 1; j < 60; j++) glow(0, side*j*.021, .052+.001*j, hot, .31*o.eject*(1-j/60));
    }
    glow(0, 0, .24, '#fff4e1', (1-o.binary)*(1-smooth(.774,.833,p)));
    if (options.pulse) ring((1-options.pulse)*2, options.pulse, COLORS.paper);
    ctx.restore();
    if (options.hudVisible !== false) {
      ctx.save();
      ctx.strokeStyle = '#bcdfff38';
      ctx.beginPath();
      for (let i = -160; i <= 160; i++) {
        const x = i/160, d = p-.54+x*.11;
        const y = (.003+.022*Math.exp(-d*d*350))*Math.sin(x*23+Math.atan(d*25)*15+TAU*p);
        ctx.lineTo(width*(.5+x*.17), height*(.926+y*(1-x*x)));
      }
      ctx.stroke();
      ctx.restore();
    }
    return frame;
  }

  function create(canvas, options = {}) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: true });
    let device;
    const ctx = gl ? null : canvas.getContext('2d');
    const media = root.matchMedia?.('(prefers-reduced-motion: reduce)');
    const duration = options.duration || DURATION;
    const state = {
      renderer: gl ? 'webgl2' : 'canvas2d',
      running: false, paused: options.paused ?? !!media?.matches, hudVisible: options.hudVisible !== false,
      time: options.time ?? (media?.matches ? duration*.2 : 0),
      pointer: { x: 0, y: 0 }, pulse: 0, origin: { x: 0, y: 0 }, destroyed: false,
    };
    let raf = 0, last = null, target = { x: 0, y: 0 };
    // Once WebGL owns this canvas, getContext('2d') cannot take it over.
    // Leave the host and its close button usable until the next mount.
    function disable(error) {
      device?.destroy();
      device = null;
      state.error = String(error);
      state.running = false;
      schedule();
    }
    if (gl) {
      try {
        device = gpu(gl);
        state.format = device.format;
      } catch (error) {
        disable(error);
      }
    }
    function render(time = state.time) {
      const frame = frameState(time, duration);
      if (state.destroyed || state.error) return frame;
      state.time = frame.seconds;
      if (device) {
        try {
          device.draw(canvas.width, canvas.height, frame, state);
        } catch (error) {
          // Framebuffers are created lazily on the first draw and after resize.
          disable(error);
        }
      } else renderFrame(ctx, canvas.width, canvas.height, state.time, { ...state, duration });
      return frame;
    }
    function resize() {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(2, root.devicePixelRatio || 1, 1920/Math.max(1,rect.width), 1200/Math.max(1,rect.height));
      const w = Math.max(1, Math.round(rect.width*dpr)), h = Math.max(1, Math.round(rect.height*dpr));
      if (canvas.width === w && canvas.height === h && state.sized) return;
      canvas.width = w;
      canvas.height = h;
      state.sized = true;
      render();
    }
    function tick(now) {
      raf = 0;
      const dt = last === null ? 0 : (now-last)/1000;
      last = now;
      const k = 1 - Math.exp(-dt*6);
      state.pointer.x += (target.x-state.pointer.x)*k;
      state.pointer.y += (target.y-state.pointer.y)*k;
      state.pulse = Math.max(0, state.pulse-dt/1.17);
      render(state.time + (state.paused ? 0 : dt));
      schedule();
    }
    function schedule() {
      const active = state.running && !root.document?.hidden && (!state.paused || state.pulse > 0);
      if (active && !raf) raf = root.requestAnimationFrame(tick);
      if (!active) {
        if (raf) root.cancelAnimationFrame(raf);
        raf = 0;
        last = null;
      }
    }
    function motion() {
      state.paused = media.matches;
      state.pulse = 0;
      if (state.paused) render(duration*.2);
      schedule();
    }
    const observer = root.ResizeObserver && new root.ResizeObserver(resize);
    observer?.observe(canvas);
    root.document?.addEventListener('visibilitychange', schedule);
    media?.addEventListener('change', motion);
    resize();
    return {
      start() { state.running = !state.destroyed && !state.error; schedule(); return this; },
      stop() { state.running = false; schedule(); return this; },
      pulse() {
        if (!media?.matches) {
          state.origin = { ...target };
          state.pulse = 1;
          schedule();
        }
        return this;
      },
      setPointer(x, y) {
        target = { x: clamp(+x || 0, -1, 1), y: clamp(+y || 0, -1, 1) };
        return this;
      },
      setHudVisible(visible) { state.hudVisible = !!visible; render(); return this; },
      setPaused(value) { state.paused = !!value; schedule(); return this; },
      seek(seconds) { last = null; render(seconds); return this; },
      render,
      destroy() {
        if (state.destroyed) return;
        this.stop();
        state.destroyed = true;
        observer?.disconnect();
        root.document?.removeEventListener('visibilitychange', schedule);
        media?.removeEventListener('change', motion);
        device?.destroy();
      },
      get state() { return { ...state, pointer: { ...state.pointer }, origin: { ...state.origin } }; },
    };
  }
  root.KilonovaFilm = Object.freeze({ DURATION, COLORS, frameState, renderFrame, create });
})(typeof window === 'undefined' ? globalThis : window);
