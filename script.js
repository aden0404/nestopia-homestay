document.getElementById('f').addEventListener('submit',function(e){
  e.preventDefault();
  var d=new FormData(this),err=document.getElementById('err');
  if(d.get('b')<=d.get('a')){err.textContent='Check-out must be after check-in.';return;}
  err.textContent='';
  var t='Hello Nestopia, I would like to check availability.\nName: '+d.get('n')+'\nCheck-in: '+d.get('a')+'\nCheck-out: '+d.get('b')+'\nGuests: '+d.get('g')+'\nBooking: '+d.get('t');
  if(d.get('m'))t+='\nNote: '+d.get('m');
  window.open('https://wa.me/919086000609?text='+encodeURIComponent(t),'_blank');
});