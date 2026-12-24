import test from 'node:test';
import assert from 'node:assert/strict';
import { placeBar, snapBar, barShape, barSize, validAnchor } from '../src/platform/bar.mjs';

const AREA={x:340,y:1080,width:1920,height:1034};

test('every form keeps one center, on screen, even near a corner: hover opens the bar in place',()=>{
  for(const edge of ['bottom','left','right'])for(const at of [0,0.01,0.3,0.5,0.99,1]){
    const place=mode=>placeBar(AREA,{edge,at},...barSize(mode,edge)),pill=place('rest');
    for(const mode of ['rest','open','live','note']){const big=place(mode),middle=p=>edge==='bottom'?p.x+p.width/2:p.y+p.height/2;
      if(mode!=='note')assert.ok(Math.abs(middle(big)-middle(pill))<=1,`${mode} ${edge} ${at}`);
      assert.ok(big.x>=AREA.x&&big.y>=AREA.y&&big.x+big.width<=AREA.x+AREA.width&&big.y+big.height<=AREA.y+AREA.height);}
  }
});

test('a dropped bar snaps to the nearest edge and keeps its place along it',()=>{
  assert.deepEqual(snapBar(AREA,1300,2000),{edge:'bottom',at:0.5});
  assert.deepEqual(snapBar(AREA,400,1080+517),{edge:'left',at:0.5});
  assert.deepEqual(snapBar(AREA,2300,1000),{edge:'right',at:0});
  assert.equal(barSize('constructor','left'),undefined);
  for(const bad of [null,{},{edge:'top',at:0.5},{edge:'left',at:'0.5'},{edge:'left',at:NaN},{edge:'left',at:1.1}])assert.equal(validAnchor(bad),false);
});

test('in a window larger than asked, only the resting pill at its edge is kept',()=>{
  for(const [edge,real] of [['bottom',{width:56,height:40}],['left',{width:40,height:56}],['right',{width:40,height:56}]]){
    const [width,height]=barSize('rest',edge),[part]=barShape(edge,real,width,height),window=placeBar(AREA,{edge,at:0.5},real.width,real.height);
    // On screen it is exactly where the small window would have been.
    assert.deepEqual({x:window.x+part.x,y:window.y+part.y,width:part.width,height:part.height},placeBar(AREA,{edge,at:0.5},width,height));
  }
  assert.deepEqual(barShape('bottom',{width:241,height:93},240,92),[]);
});
