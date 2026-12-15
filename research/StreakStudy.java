import com.eduquest.service.StreakRuns;
import java.time.LocalDate;
import java.util.*;
import java.io.*;

/** Evaluate completed histories once every event has arrived. Java 17+. */
public class StreakStudy {
    static final LocalDate ORIGIN = LocalDate.of(2025, 1, 1);
    static final int DAYS = 35;
    static int truth(Set<Integer> active, int day) {
        int end = active.contains(day) ? day : day-1, length = 0;
        while (active.contains(end--)) length++;
        return length;
    }
    static int eventModel(Set<Integer> active,int day) {
        List<LocalDate> dates=active.stream().filter(d -> d<=day).sorted().map(ORIGIN::plusDays).toList();
        if(dates.isEmpty() || dates.get(dates.size()-1).isBefore(ORIGIN.plusDays(day-1))) return 0;
        return StreakRuns.fromDays(dates).latest();
    }
    static int legacy(Set<Integer> arrivals, int day) {
        int last=-9, current=0;
        for(int d=0;d<=day;d++) if(arrivals.contains(d)) {
            current=last==-9?1:(d==last+1?current+1:current);
            last=d;
        }
        return current;
    }
    public static void main(String[] args) throws Exception {
        if (args.length>0 && args[0].equals("properties")) {
            try(var lines=new BufferedReader(new InputStreamReader(System.in))) {
                for(String line; (line=lines.readLine())!=null;) {
                    List<LocalDate> dates=Arrays.stream(line.split(",")).filter(s->!s.isBlank())
                        .mapToInt(Integer::parseInt).distinct().sorted().mapToObj(ORIGIN::plusDays).toList();
                    StreakRuns runs=StreakRuns.fromDays(dates);
                    System.out.println(runs.latest()+","+runs.longest());
                }
            }
            return;
        }
        System.out.println("seed,learner,delay_max_days,model,student_days,current_exact,undercount,overcount,false_break,missed_break,longest_exact");
        for(int maxDelay : new int[]{0,3,7}) for(int learner=0;learner<100;learner++){
            long seed=20261206L+learner;
            Random rng=new Random(seed), delay=new Random(seed*31);
            Set<Integer> events=new HashSet<>(), arrivals=new HashSet<>();
            for(int d=0;d<DAYS;d++) if(rng.nextDouble()<.70){
                events.add(d);arrivals.add(d+delay.nextInt(maxDelay+1));
            }
            for(String model:List.of("legacy","arrival","event")){
                int exact=0,under=0,over=0,falseBreak=0,missedBreak=0,longestExact=0,oracleMax=0,modelMax=0;
                for(int d=0;d<DAYS+maxDelay;d++){
                    int expected=truth(events,d);
                    int observed=switch(model){case "legacy"->legacy(arrivals,d);case "arrival"->eventModel(arrivals,d);default->eventModel(events,d);};
                    if(expected==observed)exact++; else if(observed<expected)under++;else over++;
                    if(expected>0 && observed==0)falseBreak++;
                    if(expected==0 && observed>0)missedBreak++;
                    oracleMax=Math.max(oracleMax,expected);modelMax=Math.max(modelMax,observed);
                    if(oracleMax==modelMax)longestExact++;
                }
                System.out.printf("%d,%d,%d,%s,%d,%d,%d,%d,%d,%d,%d%n",seed,learner,maxDelay,model,DAYS+maxDelay,exact,under,over,falseBreak,missedBreak,longestExact);
            }
        }
    }
}
