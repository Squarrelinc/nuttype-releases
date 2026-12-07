package com.squarrel.nuttype;

public final class RoutesCheck {
  static void expect(boolean ok,String what){if(!ok)throw new AssertionError(what);}
  public static void main(String[] args){
    // Every combination: sconnect pinned wins, then cloud selected, then the plain private URL.
    for(int i=0;i<8;i++){
      boolean pinned=(i&4)!=0,cloud=(i&2)!=0,plain=(i&1)!=0;
      Routes.Route want=pinned?Routes.Route.SCONNECT:cloud?Routes.Route.CLOUD:plain?Routes.Route.PLAIN:Routes.Route.NONE;
      expect(Routes.pick(pinned,cloud,plain)==want,"pick "+pinned+" "+cloud+" "+plain);
    }
    expect(Routes.text(Routes.Route.SCONNECT,"Desk",false).equals("Desk (sconnect)"),"sconnect names the computer");
    expect(Routes.text(Routes.Route.SCONNECT,null,false).equals("Your computer (sconnect)"),"sconnect without a name");
    expect(Routes.text(Routes.Route.CLOUD,null,true).equals("Cloud relay · private URL as fallback"),"cloud with fallback");
    expect(Routes.text(Routes.Route.CLOUD,null,false).equals("Cloud relay"),"cloud alone");
    expect(Routes.text(Routes.Route.PLAIN,null,true).equals("Private URL"),"plain");
    expect(Routes.text(Routes.Route.NONE,null,false).equals("Not connected"),"none, never Connected");
    System.out.println("routes: ok");
  }
}
