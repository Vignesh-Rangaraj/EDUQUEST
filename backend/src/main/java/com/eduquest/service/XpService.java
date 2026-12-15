package com.eduquest.service;

import com.eduquest.domain.Student;
import com.eduquest.domain.StudentXpTransaction;
import com.eduquest.repository.StudentRepository;
import com.eduquest.repository.StudentXpTransactionRepository;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.LocalDateTime;
import java.time.LocalDate;
import jakarta.persistence.EntityManager;
import org.springframework.jdbc.core.JdbcTemplate;

@Service
public class XpService {

    private final StudentXpTransactionRepository xpTransactionRepository;
    private final StudentRepository studentRepository;
    private final BadgeService badgeService;
    private final LevelService levelService;
    private final CoinService coinService;
    private final StreakService streakService;

    private final EntityManager em;
    private final JdbcTemplate jdbc;

    public XpService(
            EntityManager em, JdbcTemplate jdbc,
            StudentXpTransactionRepository xpTransactionRepository,
            StudentRepository studentRepository,
            BadgeService badgeService,
            LevelService levelService,
            CoinService coinService,
            StreakService streakService) {
        this.em = em;
        this.jdbc = jdbc;
        this.xpTransactionRepository = xpTransactionRepository;
        this.studentRepository = studentRepository;
        this.badgeService = badgeService;
        this.levelService = levelService;
        this.coinService = coinService;
        this.streakService = streakService;
    }

    @Transactional
    public boolean awardXp(Long studentId, Long activityId, Integer xpReward, String reason) {
        if (studentId == null) return false;
        Student student = lockStudent(studentId);
        return awardXp(student, activityId, xpReward, reason, LocalDate.now(student.schoolZone()));
    }

    Student lockStudent(Long studentId) {
        jdbc.queryForObject("select id from students where id=? for update", Long.class, studentId);
        Student student = studentRepository.findById(studentId)
                .orElseThrow(() -> new IllegalArgumentException("Unknown student."));
        // Refresh even when an HTTP request has already loaded this entity.
        em.refresh(student);
        return student;
    }

    boolean awardXp(Student student, Long activityId, Integer xpReward, String reason, LocalDate day) {
        Long studentId = student.getId();
        if (activityId != null) streakService.recordActivity(student, day);
        if (xpReward == null || xpReward <= 0) {
            return false;
        }

        // If activity-based, check idempotency
        if (activityId != null && xpTransactionRepository.findByStudentIdAndActivityId(studentId, activityId).isPresent()) {
            return false; // Already awarded!
        }

int oldXp = student.getXp() != null ? student.getXp() : 0;
        int newXp = oldXp + xpReward;
        int newLevel = levelService.calculateLevel(newXp);

        student.setXp(newXp);
        student.setLevel(newLevel);
        studentRepository.save(student);

        // Record XP Transaction
        StudentXpTransaction tx = StudentXpTransaction.builder()
                .studentId(studentId)
                .activityId(activityId)
                .xpAwarded(xpReward)
                .reason(reason != null ? reason : "ACTIVITY_COMPLETION")
                .createdAt(LocalDateTime.now())
                .build();
        xpTransactionRepository.save(tx);

        // Auto coin conversion (10 coins for every 100 XP threshold crossed)
        int coinsToAward = (newXp / 100) * 10 - (oldXp / 100) * 10;
        if (coinsToAward > 0) {
            coinService.awardCoins(studentId, coinsToAward, "XP_MILESTONE_CONVERSION");
        }

        // Record active streak
        // Qualifying learning days are recorded independently of first-time XP.

        // Evaluate achievements / badges
        badgeService.evaluateBadges(studentId);

        return true;
    }

    @Transactional
    public boolean awardDailyLoginXp(Long studentId) {
        if (studentId == null) return false;
        Student student = lockStudent(studentId);
        LocalDate today = LocalDate.now(student.schoolZone());
        if (jdbc.update("insert into student_login_days(student_id,login_date) values (?,?) on conflict do nothing", studentId, today) == 0) return false;
        return awardXp(student, null, 10, "DAILY_LOGIN", today);
    }
}
