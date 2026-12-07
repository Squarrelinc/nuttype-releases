package com.squarrel.nuttype;

import java.util.*;
import java.util.concurrent.*;

// Schedules RecordingService and MicTest drive through CaptureGate. Latches fix the order; no timing race.
public final class CaptureGateCheck {
  static void expect(boolean ok,String what){if(!ok)throw new AssertionError(what);}
  public static void main(String[] args) throws Exception {
    List<String> said=new ArrayList<>();
    // Cancel while the recorder opens, then an immediate retry: the retry is refused (its caller answers it),
    // the cancelled worker never starts recording nor announces Listening, and the mic stays held until release.
    CaptureGate gate=new CaptureGate();
    expect(gate.claim(),"First START claims.");
    gate.cancel(()->said.add("Cancelled."));
    expect(!gate.claim(),"Retry while the cancelled worker runs is refused.");
    expect(!gate.live()&&gate.cancelled(),"Worker sees cancel before starting the recorder.");
    expect(!gate.announce(()->said.add("Listening…")),"No Listening after cancel.");
    expect(gate.held(),"Hardware held until the recorder is released: test record and playback refused.");
    gate.released();expect(!gate.held(),"Released hardware frees test playback.");
    expect(!gate.claim(),"Still busy until the worker exits.");
    gate.done();expect(gate.claim()&&gate.live()&&!gate.cancelled(),"After exit a new START claims afresh.");
    expect(said.equals(List.of("Cancelled.")),"Only the cancel notice: "+said);
    // Stop before start: not cancelled, not live.
    gate.stop();expect(!gate.live()&&!gate.cancelled(),"Stop ends recording without cancel.");gate.done();
    // Cancel racing an announce in progress: the cancel notice waits, so Listening is never after Cancelled.
    CaptureGate racing=new CaptureGate();racing.claim();List<String> order=Collections.synchronizedList(new ArrayList<>());
    CountDownLatch inside=new CountDownLatch(1),go=new CountDownLatch(1);
    Thread worker=new Thread(()->racing.announce(()->{inside.countDown();try{go.await();}catch(InterruptedException e){}order.add("Listening…");}));
    worker.start();inside.await();
    Thread cancel=new Thread(()->racing.cancel(()->order.add("Cancelled.")));cancel.start();
    while(cancel.getState()!=Thread.State.BLOCKED&&cancel.isAlive())Thread.onSpinWait();
    expect(order.isEmpty(),"Cancel waits for the announce in progress.");
    go.countDown();worker.join();cancel.join();
    expect(order.equals(List.of("Listening…","Cancelled.")),"Order kept: "+order);
    expect(!racing.announce(()->order.add("late")),"Nothing announced after cancel.");
    System.out.println("Android capture gate schedules pass.");
  }
}
