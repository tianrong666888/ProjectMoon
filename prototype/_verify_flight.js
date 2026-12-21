require('./physics.js');
const P = globalThis.Physics;
const T = P.CONFIG.THRESH;
const mu=P.CONFIG.g0*Math.pow(P.CONFIG.R*1000,2);

function flyToOrbit(cfgKey, label){
  const [b,s1,s2,s3]=cfgKey.split('/');
  const cfg=P.makeCfg({boosters:+b,s1,s2,s3:(s3==='none'?'none':s3),payload:6},{});
  const st=P.createState({boosters:+b,s1,s2,s3:(s3==='none'?'none':s3),payload:6},cfg,6);
  const pool0=st.dvPool;
  let verdict='PENDING', tEnd=0;
  for(let i=0;i<2400;i++){
    P.stepPhysics(st,{pitch:P.referencePitch(st),throttle:100},cfg,1);
    verdict=P.classify(st,cfg);
    if(verdict!=='PENDING'){tEnd=st.t;break;}
  }
  const used=(pool0-st.dvPool);
  const dvInfo=P.calcDeltaV({boosters:+b,s1,s2,s3:(s3==='none'?'none':s3),payload:6},6);
  console.log(`  ${label.padEnd(12)} ${verdict.padEnd(18)} t=${tEnd.toFixed(0)}s  y=${(st.y/1000).toFixed(0)}km v=${Math.hypot(st.vx,st.vy).toFixed(0)}m/s  入轨耗Δv=${(used/1000).toFixed(3)}km/s  池余=${(st.dvPool/1000).toFixed(3)}km/s  理论总Δv=${dvInfo.totalDv.toFixed(3)}  分级=${JSON.stringify(Object.fromEntries(Object.entries(dvInfo.byStage).map(([k,v])=>[k,+v.toFixed(2)])))}`);
  return {verdict,st,used,poolLeft:st.dvPool};
}

console.log('=== 最轻可行解实飞验证（参考控制律，载 6 t）===');
const r=flyToOrbit('2/S/L/M','2/S/L/M');
console.log('\n=== TLI 可行性 ===');
const hd=P.hohmannDv({y:r.st.y,vx:r.st.vx,vy:r.st.vy,dvVec:{x:0,y:0}});
console.log('  hohmannDv 需求 =', (hd/1000).toFixed(4),'km/s');
console.log('  入轨后池余     =', (r.poolLeft/1000).toFixed(4),'km/s');
console.log('  差额           =', ((r.poolLeft-hd)/1000).toFixed(4),'km/s', r.poolLeft>=hd?'✓ 窗口内够用':'✗ 窗口内不够');
console.log('  窗口外需求(÷0.7)=', (hd/0.7/1000).toFixed(4),'km/s', r.poolLeft>=hd/0.7?'✓ 够':'✗ 不够');

console.log('\n=== 其他候选构型实飞对照 ===');
for(const k of ['4/L/L/none','0/L/L/M','2/S/L/L','0/M/L/S','4/S/L/L','8/S/L/none']){
  flyToOrbit(k,k);
}
