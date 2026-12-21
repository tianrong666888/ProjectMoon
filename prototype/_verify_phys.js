require('./physics.js');
const P = globalThis.Physics;
const g0=P.CONFIG.g0, Rm=P.CONFIG.R*1000, mu=g0*Rm*Rm;
console.log('=== hohmannDv 独立验算（主理人基准 vs 实现）===');
function probe(y, vy, label){
  const st={y, vx:Math.sqrt(mu/(Rm+y)), vy:vy||0, dvVec:{x:0,y:0}};
  const v=P.hohmannDv(st);
  const orb=P.orbitFromState(st);
  console.log(`  ${label.padEnd(24)} hohmannDv=${(isFinite(v)?v.toFixed(4):'NaN').padStart(12)} m/s  periAlt=${(orb.periAlt/1000).toFixed(1)} km`);
  return v;
}
const v200 = probe(200e3, 0, 'LEO 200km 圆轨');
console.log('  主理人独立基准 = 3130.9744 m/s   偏差 =', (v200-3130.9744).toFixed(6), 'm/s');
probe(220e3, 0, 'LEO 220km 圆轨');
probe(180e3, 0, 'LEO 180km 圆轨');
probe(200e3, 50, 'LEO 200km +径向50m/s');
console.log('  超逃逸:', P.hohmannDv({y:200e3,vx:20000,vy:0,dvVec:{x:0,y:0}}));

console.log('\n=== 走廊带心自洽 ===');
const st={y:200e3, vx:Math.sqrt(mu/(Rm+200e3)), vy:0, dvVec:{x:0,y:0}};
const dv=P.hohmannDv(st);
const o2=P.orbitFromState({y:200e3, vx:st.vx, vy:0, dvVec:{x:dv,y:0}});
console.log('  rApo =', (o2.rApo/1000).toFixed(0), 'km   rPeri =', (o2.rPeri/1000).toFixed(0), 'km   periAlt =', (o2.periAlt/1000).toFixed(1),'km');
const chk=P.checkCorridor({y:200e3,vx:st.vx,vy:0,dvVec:{x:dv,y:0}});
console.log('  checkCorridor →', JSON.stringify({ok:chk.ok,offset:chk.offset,offsetPct:chk.offsetPct,rApo:+(chk.rApo/1000).toFixed(0),periAlt:+(chk.periAlt/1000).toFixed(1),reason:chk.reason}));

console.log('\n=== periAlt 护栏（阈值 100 km 高度）===');
for(const pa of [200e3, 120e3, 100e3, 90e3]){
  const s={y:200e3, vx:Math.sqrt(mu/(Rm+200e3)), vy:0, dvVec:{x:dv,y:0}};
  const c=P.checkCorridor(Object.assign({}, s, {periAltOverride: pa}));
  console.log(`  periAlt=${(pa/1000).toFixed(0)}km → ok=${c.ok}  reason=${c.reason||'-'}`);
}
