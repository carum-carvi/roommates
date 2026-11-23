async function wyloguj(){
  try{await fetch('/api/auth/sign-out',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})}catch(e){}
  location.href='/login.html';
}
