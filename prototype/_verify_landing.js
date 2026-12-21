require('./physics.js');
const P = globalThis.Physics;
const T = P.CONFIG.THRESH;
console.log('=== 着陆段真实模拟（复刻 app.js landingTick）===');
function land(cfgKey, poolKm){
  const [b,s1,s2,s3]=cfgKey.split('/');
  const cp={boosters:+b,s1,s2,s3:(s3==='none'?'none':s3),payload:6};
  const cfg=P.makeCfg(cp,{g0:1.62,rho0:0});
  const st=P.createState(cp,cfg,6);
  // 复刻 startLanding
  st.x=0; st.y=2500; st.vx=0; st.vy=-25; st.stage=2;
  st.prop={b:0,s1:0,s2:60000,s3:0};
  st.m=Math.max(st.m,30000);
  st.dvPool=poolKm*1000;
  const thrustN=(cfg.thrust&&cfg.thrust[2]?cfg.thrust[2]:650)*1000;
  let landed=false, touchdown=null, minPool=st.dvPool;
  for(let i=0;i<20000;i++){
    const dt=0.2;
    // autoBrake 比例控制
    const hover=Math.max(0,Math.min(100, st.m*1.62/Math.max(1,thrustN)*100));
    const rate=-st.vy;
    const targetRate=Math.max(1.8,Math.min(25, st.y/120));
    const throttle=Math.max(0,Math.min(100, hover+(rate-targetRate)*18));
    P.stepPhysics(st,{pitch:90,throttle},cfg,dt);
    minPool=Math.min(minPool,st.dvPool);
    const descent=-st.vy;
    if(st.y<=0){ st.y=0; touchdown=descent; landed=true; break; }
    if(st.dvPool<=0 && descent>5 && st.y>0) return {verdict:'F8 (燃料耗尽)',used:poolKm*1000-st.dvPool,touchdown:null};
  }
  return {verdict: landed?(touchdown<=2?'SUCCESS':'F8 (触地过快)'):'TIMEOUT',
          used: poolKm*1000-st.dvPool, touchdown};
}
console.log('\n-- 探测器池 = LOI 0.9 + 着陆 1.9 = 2.8 km/s（app.js 的设定）--');
for(const k of ['2/S/L/M','4/L/L/none','0/L/L/M','4/S/L/L']){
  const r=land(k, 2.8);
  console.log(`  ${k.padEnd(14)} → ${r.verdict.padEnd(18)} 实耗Δv=${(r.used/1000).toFixed(3)} km/s  触地=${r.touchdown!=null?r.touchdown.toFixed(2)+' m/s':'—'}`);
}
console.log('\n-- 若池更充裕 --');
for(const pool of [3.2,3.6,4.0]){
  const r=land('2/S/L/M', pool);
  console.log(`  池 ${pool.toFixed(1)} km/s → ${r.verdict.padEnd(18)} 实耗Δv=${(r.used/1000).toFixed(3)} km/s  触地=${r.touchdown!=null?r.touchdown.toFixed(2)+' m/s':'—'}`);
}
