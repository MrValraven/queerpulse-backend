import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { Affiliation } from '../affiliation/entities/affiliation.entity';
import { JobApplication } from '../jobs/entities/job-application.entity';
import { Job } from '../jobs/entities/job.entity';
import { Partner } from '../partners/entities/partner.entity';
import { CompanyTeamMember } from './entities/company-team-member.entity';
import { Company } from './entities/company.entity';

/**
 * `listings` -> `work`: the member's working life on the platform. The
 * companies they own, the company teams they sit on, the employer they
 * declared, the partner organisations they applied for or maintain, the jobs
 * they posted and the job applications they sent (with their answers and
 * cover note). A partner's review note is the staff's and stays out.
 */
@ExportContributor({
  covers: [
    Company,
    CompanyTeamMember,
    Affiliation,
    Partner,
    Job,
    JobApplication,
  ],
})
export class WorkExportContributor implements DataExportContribution {
  readonly category = 'listings';
  readonly archiveKey = 'work';

  constructor(
    @InjectRepository(Company)
    private readonly companies: Repository<Company>,
    @InjectRepository(CompanyTeamMember)
    private readonly companyTeamMembers: Repository<CompanyTeamMember>,
    @InjectRepository(Affiliation)
    private readonly affiliations: Repository<Affiliation>,
    @InjectRepository(Partner)
    private readonly partners: Repository<Partner>,
    @InjectRepository(Job)
    private readonly jobs: Repository<Job>,
    @InjectRepository(JobApplication)
    private readonly jobApplications: Repository<JobApplication>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const byCreatedAt = { order: { createdAt: 'ASC' as const } };
    const [companies, teams, affiliations, partners, jobs, applications] =
      await Promise.all([
        this.companies.find({ where: { ownerId: userId }, ...byCreatedAt }),
        this.companyTeamMembers.find({ where: { userId }, ...byCreatedAt }),
        this.affiliations.find({ where: { userId }, ...byCreatedAt }),
        this.partners.find({
          where: [{ submittedById: userId }, { ownerUserId: userId }],
          ...byCreatedAt,
        }),
        this.jobs.find({ where: { posterId: userId }, ...byCreatedAt }),
        this.jobApplications.find({
          where: { applicantId: userId },
          ...byCreatedAt,
        }),
      ]);
    return [
      ...companies.map((company) => ({
        type: 'company' as const,
        id: company.id,
        slug: company.slug,
        name: company.nameText,
        tagline: company.tagline,
        about: company.about,
        queerRun: company.queerRun,
        queerLed: company.queerLed,
        createdAt: company.createdAt.toISOString(),
        updatedAt: company.updatedAt.toISOString(),
      })),
      ...teams.map((team) => ({
        type: 'companyTeam' as const,
        id: team.id,
        companyId: team.companyId,
        createdAt: team.createdAt.toISOString(),
      })),
      ...affiliations.map((affiliation) => ({
        type: 'affiliation' as const,
        id: affiliation.id,
        companyId: affiliation.companyId,
        role: affiliation.role,
        status: affiliation.status,
        createdAt: affiliation.createdAt.toISOString(),
      })),
      ...partners.map((partner) => ({
        type: 'partner' as const,
        id: partner.id,
        slug: partner.slug,
        name: partner.name,
        status: partner.status,
        relationship:
          partner.ownerUserId === userId
            ? ('maintainer' as const)
            : ('applicant' as const),
        decidedAt: isoOrNull(partner.decidedAt),
        createdAt: partner.createdAt.toISOString(),
      })),
      ...jobs.map((job) => ({
        type: 'jobPosted' as const,
        id: job.id,
        slug: job.slug,
        companyId: job.companyId,
        title: job.title,
        status: job.status,
        createdAt: job.createdAt.toISOString(),
      })),
      ...applications.map((application) => ({
        type: 'jobApplication' as const,
        id: application.id,
        jobId: application.jobId,
        answers: application.answers,
        coverNote: application.coverNote,
        status: application.status,
        createdAt: application.createdAt.toISOString(),
      })),
    ];
  }
}
