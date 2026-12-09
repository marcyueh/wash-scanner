// Regular-way US equity settlement. Exceptional closures or delivery instructions require broker confirmation.
const calendars = new Map();
const marketCalendars = new Map();
const dayMs = 86400000;
function holidays(year,market=false) {
  const date = (month,day) => Date.UTC(year,month-1,day)/dayMs;
  const weekday = day => new Date(day*dayMs).getUTCDay();
  const observed = day => day+(weekday(day)===0?1:weekday(day)===6?-1:0);
  const monday = (month,n) => date(month,1)+(8-weekday(date(month,1)))%7+7*(n-1);
  // Gregorian Easter (Meeus/Jones/Butcher), used for the Good Friday closure.
  const a=year%19,b=Math.floor(year/100),c=year%100;
  const h=(19*a+b-Math.floor(b/4)-Math.floor((b-Math.floor((b+8)/25)+1)/3)+15)%30;
  const l=(32+2*(b%4)+2*Math.floor(c/4)-h-c%4)%7;
  const easter=h+l-7*Math.floor((a+11*h+22*l)/451)+114;
  const goodFriday=date(Math.floor(easter/31),easter%31+1)-2;
  const thanks=date(11,1)+(11-weekday(date(11,1)))%7+21;
  const set=new Set([date(1,1)+(weekday(date(1,1))===0?1:0),monday(1,3),monday(2,3),goodFriday,
    date(5,31)-(weekday(date(5,31))+6)%7,observed(date(7,4)),monday(9,1),thanks,observed(date(12,25))]);
  if(!market){set.add(monday(10,2));set.add(observed(date(11,11)));}
  else if(year===2025)set.add(date(1,9));
  else if(year===2018)set.add(date(12,5));
  if(year>=2022)set.add(observed(date(6,19)));
  return set;
}

export function equitySessionDates(through,count=20){
  let day=Date.parse(through+'T00:00:00Z')/dayMs;
  if(!Number.isInteger(day))return [];
  const dates=[];
  while(dates.length<count){
    const d=new Date(day*dayMs),year=d.getUTCFullYear();
    if(!marketCalendars.has(year))marketCalendars.set(year,holidays(year,true));
    if(d.getUTCDay()!==0 && d.getUTCDay()!==6 && !marketCalendars.get(year).has(day))dates.push(d.toISOString().slice(0,10));
    day--;
  }
  return dates.reverse();
}

export function coverSettlement(day) {
  let remaining=day>=Date.UTC(2024,4,28)/dayMs?1:day>=Date.UTC(2017,8,5)/dayMs?2:3;
  while(remaining) {
    const d=new Date(++day*dayMs),year=d.getUTCFullYear();
    if(!calendars.has(year))calendars.set(year,holidays(year));
    if(d.getUTCDay()!==0 && d.getUTCDay()!==6 && !calendars.get(year).has(day))remaining--;
  }
  return day;
}
