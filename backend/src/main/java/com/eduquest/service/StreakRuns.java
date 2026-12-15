package com.eduquest.service;

import java.time.LocalDate;
import java.util.List;

/** Length of the last run and the longest run in sorted, distinct school dates. */
public record StreakRuns(int latest, int longest) {
    public static StreakRuns fromDays(List<LocalDate> days) {
        LocalDate previous = null;
        int current = 0;
        int highest = 0;
        for (LocalDate day : days) {
            current = previous != null && day.equals(previous.plusDays(1)) ? current + 1 : 1;
            highest = Math.max(highest, current);
            previous = day;
        }
        return new StreakRuns(current, highest);
    }
}
