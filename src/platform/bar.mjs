// Where the dictation bar sits: an edge (bottom, left, right) and how far along it (0 to 1), on the cursor's screen.
// The KWin script carries placeBar and snapBar as source text (src/platform/kwin.mjs): plain syntax, no outer names.
export const EDGES=['bottom','left','right'];
export const validAnchor=value=>!!value&&EDGES.includes(value.edge)&&Number.isFinite(value.at)&&value.at>=0&&value.at<=1;

// Every form shares one center, kept far enough from the corners for the widest tools: the bar grows and shrinks in
// place under the pointer. Only the message card, wider still, may shift near a corner.
export function placeBar(area,anchor,width,height){
  const side=anchor.edge!=='bottom',span=side?area.height:area.width,size=side?height:width,room=side?84:120;
  const center=Math.max(room,Math.min(anchor.at*span,span-room)),along=Math.round(Math.max(0,Math.min(center-size/2,span-size)));
  if(side)return {x:anchor.edge==='left'?area.x:area.x+area.width-width,y:area.y+along,width:width,height:height};
  return {x:area.x+along,y:area.y+area.height-height,width:width,height:height};
}

// The anchor nearest to a bar dropped with its center at x, y.
export function snapBar(area,x,y){
  const left=x-area.x,right=area.x+area.width-x,bottom=area.y+area.height-y,part=value=>Math.max(0,Math.min(value,1));
  if(bottom<=left&&bottom<=right)return {edge:'bottom',at:part(left/area.width)};
  return {edge:left<=right?'left':'right',at:part((y-area.y)/area.height)};
}

// Window sizes per mode, [width, height]. rest: the thin pill. open: hover tools and their tooltip. live: a dictation
// at work. note: a message with its actions.
const SIZES={rest:[56,12],open:[240,92],live:[168,48],note:[372,132]},SIDE={rest:[12,56],open:[240,140],live:[48,168],note:[372,132]};
export const barSize=(mode,edge)=>{const sizes=edge==='bottom'?SIZES:SIDE;return Object.hasOwn(sizes,mode)?sizes[mode]:undefined;};

// Windows gives no window under about 32 by 39 px. In a larger window than the bar needs (real), this is the part the bar
// needs: against its edge, where the page draws the pill. Empty: all of it, also when only display scaling rounded it up.
export function barShape(edge,real,width,height){
  if(real.width-width<4&&real.height-height<4)return [];
  return [{x:edge==='right'?Math.max(0,real.width-width):0,y:edge==='bottom'?Math.max(0,real.height-height):0,width,height}];
}
