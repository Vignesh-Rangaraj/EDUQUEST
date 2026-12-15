package com.eduquest.service;

import com.eduquest.domain.Student;
import com.eduquest.domain.StudentXpTransaction;
import com.eduquest.repository.StudentRepository;
import com.eduquest.repository.StudentXpTransactionRepository;
import org.springframework.jdbc.core.JdbcTemplate;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.LocalDate;
import java.time.LocalDateTime;

@Service
public class StreakService {

    private final StudentRepository studentRepository;
    private final StudentXpTransactionRepository xpTransactionRepository;
    private final LevelService levelService;
    private final CoinService coinService;

    private final JdbcTemplate jdbc;

    public StreakService(
            JdbcTemplate jdbc,
            StudentRepository studentRepository,
            StudentXpTransactionRepository xpTransactionRepository,
            LevelService levelService,
            CoinService coinService) {
        this.jdbc = jdbc;
        this.studentRepository = studentRepository;
        this.xpTransactionRepository = xpTransactionRepository;
        this.levelService = levelService;
        this.coinService = coinService;
    }

    @Transactional
    public void recordActivity(Student student, LocalDate day) {
        int inserted = jdbc.update("insert into student_active_days(student_id, activity_date) values (?, ?) on conflict do nothing", student.getId(), day);
        if (inserted == 0) return;
        List<LocalDate> days = jdbc.query("select activity_date from student_active_days where student_id=? order by activity_date",
                (rs, n) -> rs.getObject(1, LocalDate.class), student.getId());
        StreakRuns runs = StreakRuns.fromDays(days);
        student.setLastActiveDate(days.get(days.size() - 1));
        student.setCurrentStreak(runs.latest());
        student.setHighestStreak(Math.max(student.getHighestStreak(), runs.longest()));
        if (runs.longest() >= 7) awardMilestone(student, 100, "7_DAY_STREAK_BONUS");
        if (runs.longest() >= 30) awardMilestone(student, 500, "30_DAY_STREAK_BONUS");
    }

    private void awardMilestone(Student student, int xp, String reason) {
        if (!xpTransactionRepository.existsByStudentIdAndReason(student.getId(), reason)) awardBonusXp(student, xp, reason);
    }

    private void awardBonusXp(Student student, int bonusXp, String reason) {
        int oldXp = student.getXp() != null ? student.getXp() : 0;
        int newXp = oldXp + bonusXp;
        student.setXp(newXp);
        student.setLevel(levelService.calculateLevel(newXp));
        studentRepository.save(student);

        StudentXpTransaction tx = StudentXpTransaction.builder()
                .studentId(student.getId())
                .xpAwarded(bonusXp)
                .reason(reason)
                .createdAt(LocalDateTime.now())
                .build();
        xpTransactionRepository.save(tx);

        // Auto coin conversion (10 coins per 100 XP earned)
        int coinsToAward = (newXp / 100) * 10 - (oldXp / 100) * 10;
        if (coinsToAward > 0) {
            coinService.awardCoins(student.getId(), coinsToAward, "XP_MILESTONE_CONVERSION");
        }
    }
}
